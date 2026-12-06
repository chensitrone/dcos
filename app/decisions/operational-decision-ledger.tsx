"use client"

import Link from "next/link"
import { useEffect, useMemo, useState } from "react"

import { DataTable } from "@/components/data-table"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { buildGovernanceSurfaceLinks } from "@/lib/governance-navigation"
import type { OperationalDecisionLedgerProjection } from "@/lib/decision-ledger/types"

async function fetchLedger(): Promise<OperationalDecisionLedgerProjection> {
  const response = await fetch("/api/decisions/ledger", { cache: "no-store", credentials: "same-origin" })
  const body = (await response.json()) as { ledger?: OperationalDecisionLedgerProjection; error?: string }
  if (!response.ok || !body.ledger) throw new Error(body.error ?? "Operational decision ledger unavailable")
  return body.ledger
}

export function OperationalDecisionLedger({ focusTicketId }: { focusTicketId?: string }) {
  const [ledger, setLedger] = useState<OperationalDecisionLedgerProjection | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void fetchLedger()
      .then((next) => {
        if (!cancelled) {
          setLedger(next)
          setError(null)
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setLedger(null)
          setError(reason instanceof Error ? reason.message : "Operational decision ledger unavailable")
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  const rows = useMemo(() => {
    if (!ledger) return []
    if (!focusTicketId) return ledger.records
    return ledger.records.toSorted((left, right) => {
      const leftMatch = left.ticketId === focusTicketId ? 1 : 0
      const rightMatch = right.ticketId === focusTicketId ? 1 : 0
      return rightMatch - leftMatch || right.seq - left.seq
    })
  }, [focusTicketId, ledger])

  return (
    <Card id="operational-ledger">
      <CardHeader>
        <CardTitle>Operational Decision Ledger</CardTitle>
        <CardDescription>
          Append-only、evidence-bound 的运营治理账本。记录 decision provenance，但 finalTruthAuthority 永远为 false，不替代 reconciliation truth。
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {focusTicketId ? (
          <div className="rounded-md border bg-muted/30 px-3 py-2 text-sm">
            深链聚焦 ticketId：<span className="font-mono font-medium">{focusTicketId}</span>。仅把匹配记录排到前面，不改变账本内容或 authority。
          </div>
        ) : null}
        {ledger ? (
          <>
            <div className="flex flex-wrap gap-2 text-sm">
              <Badge variant="outline">records {ledger.metrics.total}</Badge>
              <Badge variant="outline">latest seq {ledger.metrics.latestSeq}</Badge>
              <Badge variant="outline">evidence-bound {ledger.metrics.evidenceBound}</Badge>
              <Badge variant="outline">truth authority: false</Badge>
              <Badge variant="outline">legacy migrated: no</Badge>
            </div>
            <DataTable
              rows={rows}
              getRowKey={(record) => record.decisionId}
              columns={[
                { header: "Seq", className: "min-w-16", cell: (record) => `#${record.seq}` },
                { header: "时间", className: "min-w-48", cell: (record) => record.effectiveAt },
                { header: "类型", className: "min-w-36", cell: (record) => <Badge variant="secondary">{record.decisionType}</Badge> },
                { header: "Actor", className: "min-w-44", cell: (record) => `${record.actorRole}:${record.actorId}` },
                { header: "Scope", className: "min-w-48", cell: (record) => record.scope },
                { header: "Decision", className: "min-w-80", cell: (record) => <span className="font-medium">{record.decision}</span> },
                { header: "Evidence", className: "min-w-64", cell: (record) => <div><div>{record.evidenceRefs.length} ref(s)</div><div className="font-mono text-xs text-muted-foreground">{record.evidenceDigest.slice(0, 16)}…</div></div> },
                {
                  header: "Ticket / Navigation",
                  className: "min-w-64",
                  cell: (record) => {
                    if (!record.ticketId) return record.verdictId ?? "—"
                    const links = buildGovernanceSurfaceLinks({ ticketId: record.ticketId })
                    const board = links.find((link) => link.id === "court_board")
                    const queue = links.find((link) => link.id === "review_queue")
                    return (
                      <div className="grid gap-1 text-xs">
                        <span className="font-mono">{record.ticketId}</span>
                        <div className="flex flex-wrap gap-2">
                          {board ? <Link className="underline underline-offset-4" href={board.href}>Court Board</Link> : null}
                          {queue ? <Link className="underline underline-offset-4" href={queue.href}>Review Queue</Link> : null}
                        </div>
                        {record.verdictId ? <span className="text-muted-foreground">verdict: {record.verdictId}</span> : null}
                      </div>
                    )
                  },
                },
              ]}
            />
          </>
        ) : (
          <p className="text-sm text-muted-foreground">{error ? `Ledger 暂不可用：${error}` : "正在读取 Operational Decision Ledger…"}</p>
        )}
      </CardContent>
    </Card>
  )
}
