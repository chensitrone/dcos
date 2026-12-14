import type { ReviewVerdict } from "@/lib/review/types"
import type { Comment, CourtBoardItem, CourtBoardReviewFinding } from "@/lib/types"

export const DEFAULT_MAX_REVIEW_ROUNDS = 3

export function resolveMaxReviewRounds(configured?: number): number {
  if (typeof configured === "number" && Number.isInteger(configured) && configured >= 1) {
    return configured
  }
  const fromEnv = Number.parseInt(process.env.DCOS_MAX_REVIEW_ROUNDS ?? "", 10)
  if (Number.isInteger(fromEnv) && fromEnv >= 1) {
    return fromEnv
  }
  return DEFAULT_MAX_REVIEW_ROUNDS
}

export interface ReworkBudgetSnapshot {
  currency: "USD"
  maximumMicrousd: string
  remainingMicrousd: string
  consumedMicrousd?: string
  reservedMicrousd?: string
}

export interface ReworkMeterReading {
  round: number
  maxReviewRounds: number
  remainingRounds: number
  exhausted: boolean
  elapsedMs: number | null
  blockingFindingsCount: number
  totalFindingsCount: number
  budget?: ReworkBudgetSnapshot
}

export function countPriorReturnRounds(comments?: readonly Comment[]): number {
  if (!comments || comments.length === 0) return 0
  return comments.filter((c) => c.type === "审核" && c.verdict === "打回").length
}

export function countBlockingFindings(input: {
  findings?: readonly CourtBoardReviewFinding[]
  verdict?: ReviewVerdict | null
}): { blocking: number; total: number } {
  if (input.findings) {
    const blocking = input.findings.filter(
      (f) => f.severity === "critical" || f.severity === "high",
    ).length
    return { blocking, total: input.findings.length }
  }
  if (input.verdict) {
    const highRisks = (input.verdict.risks ?? []).filter((r) => r.severity === "high").length
    const requiredFixes = (input.verdict.requiredFixes ?? []).length
    return {
      blocking: highRisks + requiredFixes,
      total: (input.verdict.risks ?? []).length + requiredFixes,
    }
  }
  return { blocking: 0, total: 0 }
}

export function computeElapsedMs(
  item: Pick<CourtBoardItem, "claimedAt" | "createdAt">,
  now: Date,
): number | null {
  const anchor = item.claimedAt ?? item.createdAt
  if (!anchor) return null
  const startMs = Date.parse(anchor)
  if (!Number.isFinite(startMs)) return null
  return Math.max(0, now.getTime() - startMs)
}

export function buildReworkMeter(input: {
  item: Pick<CourtBoardItem, "comments" | "claimedAt" | "createdAt" | "lastReview">
  now: Date
  maxReviewRounds?: number
  roundOverride?: number
  verdict?: ReviewVerdict | null
  findings?: readonly CourtBoardReviewFinding[]
  budget?: ReworkBudgetSnapshot
}): ReworkMeterReading {
  const maxReviewRounds = resolveMaxReviewRounds(input.maxReviewRounds)
  const round =
    typeof input.roundOverride === "number" && Number.isInteger(input.roundOverride) && input.roundOverride >= 0
      ? input.roundOverride
      : countPriorReturnRounds(input.item.comments)
  const remainingRounds = Math.max(0, maxReviewRounds - round)
  const counts = countBlockingFindings({
    findings: input.findings ?? input.item.lastReview?.findings,
    verdict: input.verdict,
  })
  return {
    round,
    maxReviewRounds,
    remainingRounds,
    exhausted: round >= maxReviewRounds,
    elapsedMs: computeElapsedMs(input.item, input.now),
    blockingFindingsCount: counts.blocking,
    totalFindingsCount: counts.total,
    ...(input.budget ? { budget: input.budget } : {}),
  }
}

function formatDurationCompact(elapsedMs: number | null): string {
  if (elapsedMs === null) return "n/a"
  const totalSec = Math.floor(elapsedMs / 1000)
  if (totalSec < 60) return `${totalSec}s`
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins < 60) return `${mins}m${secs}s`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return `${hours}h${remMins}m`
}

function formatMicrousdToUsd(microusd: string): string {
  const parsed = Number(microusd)
  if (!Number.isFinite(parsed)) return "$?"
  return `$${(parsed / 1_000_000).toFixed(2)}`
}

export function formatReworkMeterLine(meter: ReworkMeterReading): string {
  const parts = [
    `round=${meter.round}/${meter.maxReviewRounds} (remaining=${meter.remainingRounds}${meter.exhausted ? ", EXHAUSTED" : ""})`,
    `elapsed=${formatDurationCompact(meter.elapsedMs)}`,
    `blocking=${meter.blockingFindingsCount}/${meter.totalFindingsCount}`,
  ]
  if (meter.budget) {
    parts.push(
      `budget=${formatMicrousdToUsd(meter.budget.remainingMicrousd)}/${formatMicrousdToUsd(meter.budget.maximumMicrousd)}`,
    )
  }
  return `[Meter] ${parts.join(" | ")}`
}
