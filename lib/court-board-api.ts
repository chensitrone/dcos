import type { PublicReviewState, ReviewVerdict } from "@/lib/review/types"
import type { ScheduledWorkflowProjection } from "@/lib/scheduled-workflow/types"
import type { PublicReviewQueue } from "@/lib/review/queue"
import type { PublicTriggerRegistry } from "@/lib/triggers/types"
import type { CourtBoardItem, CourtBoardStatus, FinalReviewDiffInput } from "@/lib/types"

const legacyCourtBoardKey = "digital-court:court-board"

async function parseCourtBoardResponse(response: Response) {
  const data = (await response.json()) as { items?: CourtBoardItem[]; error?: string }
  if (!response.ok) {
    const error = new Error(data.error ?? "议事厅 API 请求失败") as Error & { status?: number }
    error.status = response.status
    throw error
  }
  return data.items ?? []
}

export async function fetchCourtBoardItems() {
  const response = await fetch("/api/court-board", { cache: "no-store" })
  return parseCourtBoardResponse(response)
}

export type CourtBoardUpsertPrecondition = {
  expectedUpdatedAt: string
  expectedProposalDigest: string
}

export async function upsertCourtBoardItem(item: CourtBoardItem, precondition?: CourtBoardUpsertPrecondition) {
  const response = await fetch("/api/court-board", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...item, ...(precondition ?? {}) }),
  })
  return parseCourtBoardResponse(response)
}

export async function upsertCourtBoardItems(items: CourtBoardItem[]) {
  let latestItems: CourtBoardItem[] = []
  for (const item of items) {
    latestItems = await upsertCourtBoardItem(item)
  }
  return latestItems
}

export async function migrateLegacyCourtBoardItems() {
  if (typeof window === "undefined") {
    return null
  }

  const raw = window.localStorage.getItem(legacyCourtBoardKey)
  if (!raw) {
    return null
  }

  try {
    const items = JSON.parse(raw) as CourtBoardItem[]
    if (!Array.isArray(items) || items.length === 0) {
      window.localStorage.removeItem(legacyCourtBoardKey)
      return null
    }

    const latestItems = await upsertCourtBoardItems(items)
    window.localStorage.removeItem(legacyCourtBoardKey)
    return latestItems
  } catch {
    window.localStorage.removeItem(legacyCourtBoardKey)
    return null
  }
}

async function throwApiError(response: Response, fallback: string): Promise<never> {
  let message = fallback
  try {
    const data = (await response.json()) as { error?: string; message?: string }
    message = data.error ?? data.message ?? fallback
  } catch {
    // keep fallback
  }
  const error = new Error(message) as Error & { status?: number; code?: string }
  error.status = response.status
  return Promise.reject(error)
}

function isProjectDiff(value: unknown, projectId: string): value is FinalReviewDiffInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const data = value as Record<string, unknown>
  return data.projectId === projectId && typeof data.diffStat === "string" && typeof data.truncated === "boolean" &&
    (data.unifiedDiff === undefined || typeof data.unifiedDiff === "string") &&
    (data.baseCommit === undefined || typeof data.baseCommit === "string") &&
    (data.headCommit === undefined || typeof data.headCommit === "string") &&
    Array.isArray(data.warnings) && data.warnings.every((warning) => typeof warning === "string") &&
    Array.isArray(data.changedFiles) && data.changedFiles.every((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false
      const file = value as Record<string, unknown>
      return typeof file.path === "string" && Boolean(file.path.trim()) &&
        typeof file.status === "string" && Boolean(file.status.trim()) && typeof file.safeToExpand === "boolean" &&
        (file.reason === undefined || typeof file.reason === "string")
    })
}

export async function fetchProjectDiff(projectId: string): Promise<FinalReviewDiffInput> {
  const response = await fetch(`/api/project-diff?projectId=${encodeURIComponent(projectId)}`, {
    cache: "no-store", credentials: "same-origin",
    headers: { "x-digital-court-intent": "final-review-diff" },
  })
  if (!response.ok) return throwApiError(response, "Git diff 读取失败。")
  let data: unknown
  try { data = await response.json() } catch { throw new Error("Git diff 响应不是有效 JSON。") }
  if (!isProjectDiff(data, projectId)) throw new Error("Git diff 响应缺少有效的项目、文件清单或差异字段。")
  return data
}

export async function fetchReviewQueue(): Promise<PublicReviewQueue> {
  const response = await fetch("/api/court-board/review-queue", {
    cache: "no-store",
    credentials: "same-origin",
  })
  if (!response.ok) return throwApiError(response, "审核队列读取失败")
  const data = (await response.json()) as { queue?: PublicReviewQueue }
  if (!data.queue) throw new Error("审核队列响应缺少 queue。")
  return data.queue
}

export async function fetchTriggerRegistry(): Promise<PublicTriggerRegistry> {
  const response = await fetch("/api/court-board/trigger-registry", {
    cache: "no-store",
    credentials: "same-origin",
  })
  if (!response.ok) return throwApiError(response, "触发器注册表读取失败")
  const data = (await response.json()) as { registry?: PublicTriggerRegistry }
  if (!data.registry) throw new Error("触发器注册表响应缺少 registry。")
  return data.registry
}
export async function fetchScheduledWorkflowProjection(): Promise<ScheduledWorkflowProjection> {
  const response = await fetch("/api/court-board/scheduled-workflow", {
    cache: "no-store",
    credentials: "same-origin",
  })
  if (!response.ok) return throwApiError(response, "Scheduled workflow control plane read failed")
  const data = (await response.json()) as { controlPlane?: ScheduledWorkflowProjection }
  if (!data.controlPlane) throw new Error("Scheduled workflow response missing controlPlane.")
  return data.controlPlane
}
export async function fetchReviewState(taskId: string): Promise<PublicReviewState> {
  const response = await fetch(`/api/court-board/review-state?taskId=${encodeURIComponent(taskId)}`, {
    cache: "no-store",
    credentials: "same-origin",
  })
  if (!response.ok) return throwApiError(response, "交审状态读取失败")
  const data = (await response.json()) as { state?: PublicReviewState }
  if (!data.state) throw new Error("交审状态响应缺少 state。")
  return data.state
}

export type ReviewRunClientResult = {
  attempt: {
    attemptId: string
    attemptNumber: number
    status: "running" | "failed" | "stale" | "completed"
    startedAt: string
    finishedAt?: string
    error?: string
    verdict?: ReviewVerdict
  }
  verdict: ReviewVerdict | null
  item: { id: string; status: CourtBoardStatus } | null
}

export type ReviewDispositionClientResult = {
  item: { id: string; status: CourtBoardStatus }
  reused: boolean
}

async function postReviewJson(path: string, body: unknown): Promise<unknown> {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!response.ok) return throwApiError(response, "交审请求失败")
  return response.json() as Promise<unknown>
}

export async function runCourtBoardReview(taskId: string, snapshotId: string): Promise<ReviewRunClientResult> {
  return postReviewJson("/api/court-board/review-run", { taskId, snapshotId }) as Promise<ReviewRunClientResult>
}

export async function returnCourtBoardReview(
  taskId: string,
  snapshotId: string,
  reason: string,
): Promise<ReviewDispositionClientResult> {
  return postReviewJson("/api/court-board/review-return", { taskId, snapshotId, reason }) as Promise<ReviewDispositionClientResult>
}

export async function escalateCourtBoardReview(
  taskId: string,
  snapshotId: string,
  reason: string,
): Promise<ReviewDispositionClientResult> {
  return postReviewJson("/api/court-board/review-escalate", { taskId, snapshotId, reason }) as Promise<ReviewDispositionClientResult>
}
