import type { ReviewHandoff, ReviewAttempt, ReviewVerdictName } from "@/lib/review/types"
import type { ReviewHandoffStore } from "@/lib/review/handoff-store"
import type { CourtBoardStore } from "@/lib/court-board-store"
import type { CourtBoardItem } from "@/lib/types"

export type ReviewQueueBoardStatus = "review_pending" | "needs_human"
export type ReviewQueueAgeBand = "lt_1h" | "1h_4h" | "4h_24h" | "1d_3d" | "gte_3d" | "unknown"
export type ReviewQueueBottleneckCode =
  | "needs_human"
  | "no_snapshot"
  | "handoff_not_submitted"
  | "review_not_started"
  | "review_running"
  | "review_failed"
  | "review_stale"
  | "revision_required"
  | "awaiting_finalization"
  | "awaiting_review"

export type ReviewQueueItem = {
  taskId: string
  title: string
  projectId: string
  boardStatus: ReviewQueueBoardStatus
  updatedAt: string
  queueEnteredAt: string
  queueEnteredAtSource: "board.updatedAt"
  derivedAgeMs: number | null
  ageBand: ReviewQueueAgeBand
  snapshotId: string | null
  handoffStatus: ReviewHandoff["status"] | null
  latestAttemptStatus: ReviewAttempt["status"] | null
  latestAttemptStartedAt: string | null
  latestAttemptFinishedAt: string | null
  latestVerdict: ReviewVerdictName | null
  warnings: string[]
  bottleneckCode: ReviewQueueBottleneckCode
  /** Only emitted when a future authoritative assignment source exists. */
  assignedReviewer?: string
}

export type ReviewQueueMetrics = {
  totalQueued: number
  pendingCount: number
  needsHumanCount: number
  oldestAgeMs: number | null
  oldestTaskId: string | null
  ageBands: Record<ReviewQueueAgeBand, number>
  runningReviewCount: number
  failedOrStaleReviewCount: number
  itemsWithoutSnapshot: number
  reviewDecisionsLast24h: number
  reviewDecisionsLast7d: number
  averageReviewDecisionsPerDay7d: number
}

export type PublicReviewQueue = {
  generatedAt: string
  items: ReviewQueueItem[]
  metrics: ReviewQueueMetrics
}

export type ReviewQueueService = {
  getQueue(): Promise<PublicReviewQueue>
}

type QueueDeps = {
  boardStore: Pick<CourtBoardStore, "read">
  handoffStore: Pick<ReviewHandoffStore, "listHandoffs">
  now?: () => Date
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

function timestampMs(value: string | undefined): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function reviewQueueAgeBand(ageMs: number | null): ReviewQueueAgeBand {
  if (ageMs === null) return "unknown"
  if (ageMs < HOUR_MS) return "lt_1h"
  if (ageMs < 4 * HOUR_MS) return "1h_4h"
  if (ageMs < DAY_MS) return "4h_24h"
  if (ageMs < 3 * DAY_MS) return "1d_3d"
  return "gte_3d"
}

function handoffActivityMs(handoff: ReviewHandoff): number {
  const latest = handoff.attempts.at(-1)
  const candidates = [
    latest?.finishedAt,
    latest?.startedAt,
    handoff.completedAt,
    handoff.escalatedAt,
    handoff.returnedAt,
    handoff.submittedAt,
    handoff.snapshot.createdAt,
  ].map(timestampMs).filter((value): value is number => value !== null)
  return candidates.length ? Math.max(...candidates) : 0
}

function latestHandoffForTask(taskId: string, handoffs: readonly ReviewHandoff[]): ReviewHandoff | null {
  const candidates = handoffs.filter((handoff) => handoff.snapshot.taskId === taskId)
  if (!candidates.length) return null
  return [...candidates].sort((left, right) => {
    if (left.status === "submitted" && right.status !== "submitted") return -1
    if (right.status === "submitted" && left.status !== "submitted") return 1
    return handoffActivityMs(right) - handoffActivityMs(left)
  })[0] ?? null
}

function bottleneckFor(
  boardStatus: ReviewQueueBoardStatus,
  handoff: ReviewHandoff | null,
  latestAttempt: ReviewAttempt | null,
): ReviewQueueBottleneckCode {
  if (boardStatus === "needs_human") return "needs_human"
  if (!handoff) return "no_snapshot"
  if (handoff.status !== "submitted") return "handoff_not_submitted"
  if (!latestAttempt) return "review_not_started"
  if (latestAttempt.status === "running") return "review_running"
  if (latestAttempt.status === "failed") return "review_failed"
  if (latestAttempt.status === "stale") return "review_stale"
  const verdict = latestAttempt.verdict?.verdict
  if (verdict === "needs-revision" || verdict === "rejected") return "revision_required"
  if (verdict === "approved") return "awaiting_finalization"
  return "awaiting_review"
}

function queueItem(item: CourtBoardItem, handoffs: readonly ReviewHandoff[], nowMs: number): ReviewQueueItem {
  const boardStatus = item.status as ReviewQueueBoardStatus
  const handoff = latestHandoffForTask(item.id, handoffs)
  const latestAttempt = handoff?.attempts.at(-1) ?? null
  const enteredMs = timestampMs(item.updatedAt)
  const derivedAgeMs = enteredMs === null ? null : Math.max(0, nowMs - enteredMs)
  return {
    taskId: item.id,
    title: item.title,
    projectId: item.projectId,
    boardStatus,
    updatedAt: item.updatedAt,
    queueEnteredAt: item.updatedAt,
    queueEnteredAtSource: "board.updatedAt",
    derivedAgeMs,
    ageBand: reviewQueueAgeBand(derivedAgeMs),
    snapshotId: handoff?.snapshot.snapshotId ?? null,
    handoffStatus: handoff?.status ?? null,
    latestAttemptStatus: latestAttempt?.status ?? null,
    latestAttemptStartedAt: latestAttempt?.startedAt ?? null,
    latestAttemptFinishedAt: latestAttempt?.finishedAt ?? null,
    latestVerdict: latestAttempt?.verdict?.verdict ?? null,
    warnings: handoff?.snapshot.warnings ?? [],
    bottleneckCode: bottleneckFor(boardStatus, handoff, latestAttempt),
  }
}

function throughput(handoffs: readonly ReviewHandoff[], nowMs: number, windowMs: number): number {
  const cutoff = nowMs - windowMs
  const seen = new Set<string>()
  for (const handoff of handoffs) {
    for (const attempt of handoff.attempts) {
      if (attempt.status !== "completed" || !attempt.verdict || seen.has(attempt.attemptId)) continue
      const finished = timestampMs(attempt.finishedAt)
      if (finished !== null && finished >= cutoff && finished <= nowMs) seen.add(attempt.attemptId)
    }
  }
  return seen.size
}

function metrics(items: readonly ReviewQueueItem[], handoffs: readonly ReviewHandoff[], nowMs: number): ReviewQueueMetrics {
  const ageBands: Record<ReviewQueueAgeBand, number> = {
    lt_1h: 0,
    "1h_4h": 0,
    "4h_24h": 0,
    "1d_3d": 0,
    gte_3d: 0,
    unknown: 0,
  }
  for (const item of items) ageBands[item.ageBand] += 1
  const aged = items.filter((item) => item.derivedAgeMs !== null)
    .sort((left, right) => (right.derivedAgeMs ?? 0) - (left.derivedAgeMs ?? 0))
  const decisions24h = throughput(handoffs, nowMs, DAY_MS)
  const decisions7d = throughput(handoffs, nowMs, 7 * DAY_MS)
  return {
    totalQueued: items.length,
    pendingCount: items.filter((item) => item.boardStatus === "review_pending").length,
    needsHumanCount: items.filter((item) => item.boardStatus === "needs_human").length,
    oldestAgeMs: aged[0]?.derivedAgeMs ?? null,
    oldestTaskId: aged[0]?.taskId ?? null,
    ageBands,
    runningReviewCount: items.filter((item) => item.latestAttemptStatus === "running").length,
    failedOrStaleReviewCount: items.filter((item) => item.latestAttemptStatus === "failed" || item.latestAttemptStatus === "stale").length,
    itemsWithoutSnapshot: items.filter((item) => item.snapshotId === null).length,
    reviewDecisionsLast24h: decisions24h,
    reviewDecisionsLast7d: decisions7d,
    averageReviewDecisionsPerDay7d: Number((decisions7d / 7).toFixed(2)),
  }
}

export function createReviewQueueService(deps: QueueDeps): ReviewQueueService {
  return {
    async getQueue() {
      const now = deps.now?.() ?? new Date()
      const nowMs = now.getTime()
      const [boardItems, handoffs] = await Promise.all([
        deps.boardStore.read(),
        deps.handoffStore.listHandoffs(),
      ])
      const items = boardItems
        .filter((item): item is CourtBoardItem & { status: ReviewQueueBoardStatus } =>
          item.status === "review_pending" || item.status === "needs_human")
        .map((item) => queueItem(item, handoffs, nowMs))
        .sort((left, right) => {
          const ageDiff = (right.derivedAgeMs ?? -1) - (left.derivedAgeMs ?? -1)
          return ageDiff !== 0 ? ageDiff : left.taskId.localeCompare(right.taskId)
        })
      return {
        generatedAt: now.toISOString(),
        items,
        metrics: metrics(items, handoffs, nowMs),
      }
    },
  }
}
