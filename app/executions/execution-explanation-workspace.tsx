"use client"

import Link from "next/link"
import { FormEvent, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import type { GovernanceAnswer, GovernanceQuestionType } from "@/lib/governance-query"
import { executionExplanationHref } from "@/lib/governance-navigation"

const questions: Array<{ value: GovernanceQuestionType; label: string; prompt: string }> = [
  { value: "why_allowed", label: "Why allowed", prompt: "为什么这次执行被治理链允许？" },
  { value: "within_authority", label: "Within authority", prompt: "现有证据能否证明能力落在授权范围内？" },
  { value: "which_runtime", label: "Which runtime", prompt: "观测到的实际 runtime 是什么？" },
  { value: "runtime_verified", label: "Runtime verified", prompt: "是否有独立 verification 支持 runtime 能力？" },
  { value: "truth_support", label: "Truth support", prompt: "最终结果是否得到 confirmed reconciliation 支持？" },
  { value: "why_fallback", label: "Why fallback", prompt: "是否存在明确 branches-from 回退谱系？" },
  { value: "why_rejected", label: "Why rejected", prompt: "是否存在专门的 rejection evidence？" },
]

type QueryPayload = {
  answer?: GovernanceAnswer
  error?: string
  code?: string
}

function statusVariant(status: GovernanceAnswer["status"]): "default" | "secondary" | "outline" {
  if (status === "SUPPORTED") return "default"
  if (status === "EXPLAINED") return "secondary"
  return "outline"
}

export function ExecutionExplanationWorkspace({ initialExecutionId = "", initialCapability = "" }: { initialExecutionId?: string; initialCapability?: string }) {
  const [executionId, setExecutionId] = useState(initialExecutionId)
  const [capability, setCapability] = useState(initialCapability)
  const [answers, setAnswers] = useState<Partial<Record<GovernanceQuestionType, GovernanceAnswer>>>({})
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function runExplanation(event: FormEvent) {
    event.preventDefault()
    const id = executionId.trim()
    if (!id) {
      setError("请输入 executionId。")
      return
    }

    setLoading(true)
    setError(null)
    if (typeof window !== "undefined") {
      window.history.replaceState(null, "", executionExplanationHref(id, capability.trim() || undefined))
    }
    try {
      const results = await Promise.all(questions.map(async ({ value }) => {
        const params = new URLSearchParams({ executionId: id, question: value })
        if (value === "within_authority" && capability.trim()) params.set("capability", capability.trim())
        const response = await fetch(`/api/governance-query?${params.toString()}`, {
          cache: "no-store",
          credentials: "same-origin",
        })
        const payload = await response.json() as QueryPayload
        if (!response.ok || !payload.answer) {
          throw new Error(payload.error ?? `Governance Query failed (${response.status}).`)
        }
        return [value, payload.answer] as const
      }))
      setAnswers(Object.fromEntries(results) as Partial<Record<GovernanceQuestionType, GovernanceAnswer>>)
    } catch (reason) {
      setAnswers({})
      setError(reason instanceof Error ? reason.message : "Governance Query unavailable.")
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="grid gap-5">
      <Card>
        <CardHeader>
          <CardTitle>查询一个 Execution</CardTitle>
          <CardDescription>
            GET-only。服务端只读取已有 Evidence Graph，不运行 Projector、不补写 evidence、不调用 provider/reviewer，也不改变 Board 或 reconciliation。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.7fr)_auto]" onSubmit={runExplanation}>
            <label className="grid gap-1.5 text-sm font-medium">
              executionId
              <Input value={executionId} onChange={(event) => setExecutionId(event.target.value)} placeholder="例如 deepseek-harness-..." autoComplete="off" />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              capability（可选）
              <Input value={capability} onChange={(event) => setCapability(event.target.value)} placeholder="仅用于 within_authority" autoComplete="off" />
            </label>
            <div className="flex items-end">
              <Button className="w-full lg:w-auto" type="submit" disabled={loading}>{loading ? "读取解释中…" : "解释 Execution"}</Button>
            </div>
          </form>
          {error ? (
            <div className="mt-4 rounded-md border bg-muted px-4 py-3 text-sm">
              <div className="font-medium">解释面暂不可用</div>
              <p className="mt-1 text-muted-foreground">{error}</p>
              <p className="mt-2 text-xs text-muted-foreground">如果是操作员鉴权问题，请先前往 <Link className="underline" href="/remote-access">远程写入授权</Link> 建立同源凭据；该凭据在此只用于读取治理证据。</p>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>信任边界</CardTitle>
          <CardDescription>页面显示的是 explanation，不是新的 authority source。</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm md:grid-cols-3">
          <div className="rounded-md border p-3"><div className="font-medium">Runtime evidence</div><p className="mt-1 text-muted-foreground">observed-only；不能自证 capability 或 final truth。</p></div>
          <div className="rounded-md border p-3"><div className="font-medium">Verification</div><p className="mt-1 text-muted-foreground">只支持 capability；不会授权执行，也不会证明执行结果。</p></div>
          <div className="rounded-md border p-3"><div className="font-medium">Final truth</div><p className="mt-1 text-muted-foreground">只由 confirmed reconciliation 支持。Governance Query 的 finalTruthAuthority 永远为 false。</p></div>
        </CardContent>
      </Card>

      {questions.map((question) => {
        const answer = answers[question.value]
        return (
          <Card key={question.value}>
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle>{question.label}</CardTitle>
                  <CardDescription>{question.prompt}</CardDescription>
                </div>
                {answer ? <Badge variant={statusVariant(answer.status)}>{answer.status}</Badge> : <Badge variant="muted">未查询</Badge>}
              </div>
            </CardHeader>
            <CardContent>
              {answer ? (
                <div className="grid gap-4">
                  <div>
                    <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{answer.answerCode}</div>
                    <p className="mt-1 text-sm leading-6">{answer.summary}</p>
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <div className="rounded-md border p-3 text-sm">
                      <div className="font-medium">Trust basis · {answer.trust.basis}</div>
                      <p className="mt-1 leading-6 text-muted-foreground">{answer.trust.statement}</p>
                      <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-5 text-muted-foreground">
                        {answer.trust.limits.map((limit) => <li key={limit}>{limit}</li>)}
                      </ul>
                    </div>
                    <div className="rounded-md border p-3 text-sm">
                      <div className="font-medium">Evidence path</div>
                      <div className="mt-1 text-xs leading-5 text-muted-foreground">nodes={answer.evidencePath.nodes.length} · edges={answer.evidencePath.edges.length} · refs={answer.evidencePath.evidenceRefs.length}</div>
                      <div className="mt-2 break-all font-mono text-xs leading-5 text-muted-foreground">{answer.evidencePath.evidenceRefs.join(" · ") || "No trusted evidence reference linked."}</div>
                    </div>
                  </div>
                  {answer.gaps.length ? (
                    <div className="rounded-md border p-3">
                      <div className="text-sm font-medium">Explicit GAPs</div>
                      <ul className="mt-2 space-y-1 text-xs leading-5 text-muted-foreground">
                        {answer.gaps.map((gap, index) => <li key={`${gap.code}-${index}`}><span className="font-mono">{gap.code}</span> — {gap.detail}</li>)}
                      </ul>
                    </div>
                  ) : null}
                  <div className="text-xs text-muted-foreground">finalTruthAuthority={String(answer.finalTruthAuthority)}</div>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">输入 executionId 后一次读取全部七类治理解释；缺失证据会显示 GAP，不会被推断或补造。</p>
              )}
            </CardContent>
          </Card>
        )
      })}
    </div>
  )
}
