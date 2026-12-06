import { createHash, randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

import { toIsoSecondsBeijing } from "@/lib/court-board"
import type { CourtBoardItem } from "@/lib/types"

export type BridgePolicyDecision = "allow" | "escalate" | "deny"

export type BridgeWriteToolName =
  | "dcos_claim_task"
  | "dcos_write_memory_inbox"
  | "dcos_submit_review"

export type BridgeHoldStatus = "pending_human" | "approved" | "rejected"

export interface BridgeHoldRecord {
  holdId: string
  status: BridgeHoldStatus
  toolName: BridgeWriteToolName
  actor: {
    role: string
    actorId: string
  }
  args: Record<string, unknown>
  patchedArgs?: Record<string, unknown>
  reason: string
  resourceTarget: string
  expectedResourceHash: string | null
  createdAt: string
  updatedAt: string
  resolvedAt?: string
  resolvedBy?: string
  resolutionNote?: string
  resultSummary?: string
}

export interface FileLockOptions {
  timeoutMs?: number
  retryDelayMs?: number
  staleMs?: number
}

const DEFAULT_LOCK_TIMEOUT_MS = 5_000
const DEFAULT_LOCK_RETRY_DELAY_MS = 25
const DEFAULT_LOCK_STALE_MS = 10_000

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex")
}

/**
 * Computes a deterministic SHA-256 hash over the governance-relevant state of a single board item.
 * Used for pre-write drift detection (CAS) so concurrent agents cannot silently clobber updates.
 */
export function computeTaskResourceHash(item: CourtBoardItem): string {
  const canonical = JSON.stringify({
    id: item.id,
    status: item.status,
    updatedAt: item.updatedAt,
    claimedBy: item.claimedBy ?? null,
    claimedAt: item.claimedAt ?? null,
    title: item.title,
    body: item.body,
    nextAction: item.nextAction ?? null,
    blockedBy: item.blockedBy ?? [],
    lastReview: item.lastReview ?? null,
    commentsCount: item.comments?.length ?? 0,
    lastCommentTs: item.comments?.at(-1)?.ts ?? null,
    decisionApproval: item.decisionApproval ?? null,
  })
  return sha256Hex(canonical)
}

/**
 * Computes a SHA-256 hash over the entire board snapshot (sorted by item id for stability).
 */
export function computeBoardResourceHash(items: readonly CourtBoardItem[]): string {
  const ordered = [...items]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((item) => ({ id: item.id, hash: computeTaskResourceHash(item) }))
  return sha256Hex(JSON.stringify(ordered))
}

/**
 * Computes SHA-256 of an existing file on disk, or null if the file does not exist.
 */
export async function computeFileContentHash(filePath: string): Promise<string | null> {
  try {
    const content = await fs.readFile(filePath)
    return sha256Hex(content)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Cross-process atomic file lock using exclusive creation (`wx`) with stale-lock recovery.
 * Shared by court-board store and MCP bridge so concurrent processes serialize cleanly.
 */
export async function withFileLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_LOCK_RETRY_DELAY_MS
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS
  const resolvedTarget = path.resolve(targetPath)
  const lockPath = path.join(path.dirname(resolvedTarget), `.${path.basename(resolvedTarget)}.lock`)
  const lockId = randomUUID()
  const deadline = Date.now() + timeoutMs

  await fs.mkdir(path.dirname(lockPath), { recursive: true })

  let acquired = false
  while (!acquired) {
    const payload = JSON.stringify({ lockId, pid: process.pid, createdAt: Date.now() })
    try {
      await fs.writeFile(lockPath, payload, { encoding: "utf8", flag: "wx" })
      acquired = true
      break
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error

      // Check if an existing lock is stale (e.g. crashed process).
      try {
        const stat = await fs.stat(lockPath)
        const ageMs = Date.now() - stat.mtimeMs
        if (ageMs > staleMs) {
          await fs.unlink(lockPath).catch(() => undefined)
          continue
        }
      } catch {
        // Lock was released concurrently; retry immediately.
        continue
      }

      if (Date.now() >= deadline) {
        throw new Error(`获取文件并发锁超时（${path.basename(resolvedTarget)}），请稍后重试。`)
      }
      await sleep(retryDelayMs)
    }
  }

  try {
    return await fn()
  } finally {
    try {
      const raw = await fs.readFile(lockPath, "utf8")
      const parsed = JSON.parse(raw) as { lockId?: string }
      if (parsed.lockId === lockId) {
        await fs.unlink(lockPath).catch(() => undefined)
      }
    } catch {
      // Lock already removed or unreadable; nothing left to release.
    }
  }
}

export function resolveHoldsPath(boardPath: string, explicitHoldsPath?: string): string {
  if (explicitHoldsPath) return path.resolve(explicitHoldsPath)
  if (process.env.DCOS_BRIDGE_HOLDS_PATH?.trim()) {
    return path.resolve(process.env.DCOS_BRIDGE_HOLDS_PATH.trim())
  }
  return path.join(path.dirname(path.resolve(boardPath)), "bridge_holds.json")
}

export function parseEscalateTools(explicit?: readonly string[]): Set<string> {
  if (explicit) {
    return new Set(explicit.map((item) => item.trim()).filter(Boolean))
  }
  const raw = process.env.DCOS_BRIDGE_ESCALATE_TOOLS ?? ""
  return new Set(
    raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean),
  )
}

export interface WritePolicyEvaluationInput {
  toolName: BridgeWriteToolName
  isOverwrite?: boolean
  isHighRiskStateChange?: boolean
  reasonDetail?: string
  escalateTools?: readonly string[]
}

export type WritePolicyEvaluation =
  | { decision: "allow" }
  | { decision: "escalate"; reason: string }

/**
 * Evaluates whether a write tool call (which has ALREADY passed all hard deny checks)
 * should proceed immediately (`allow`) or enter the human Hold queue (`escalate`).
 */
export function evaluateWritePolicy(input: WritePolicyEvaluationInput): WritePolicyEvaluation {
  const configuredEscalate = parseEscalateTools(input.escalateTools)
  if (configuredEscalate.has("*") || configuredEscalate.has(input.toolName)) {
    return {
      decision: "escalate",
      reason:
        input.reasonDetail ??
        `策略配置要求将写操作 ${input.toolName} 挂起进入 Hold 队列，等待人工确认或改参后放行。`,
    }
  }

  if (input.isOverwrite) {
    return {
      decision: "escalate",
      reason:
        input.reasonDetail ??
        `目标资源已存在，覆写操作（${input.toolName}）默认挂起进入 Hold 队列，等待人工确认。`,
    }
  }

  if (input.isHighRiskStateChange) {
    return {
      decision: "escalate",
      reason:
        input.reasonDetail ??
        `高危状态变更（${input.toolName}）默认挂起进入 Hold 队列，等待人工确认或改参后放行。`,
    }
  }

  return { decision: "allow" }
}

async function readHoldsUnlocked(holdsPath: string): Promise<BridgeHoldRecord[]> {
  try {
    const raw = await fs.readFile(holdsPath, "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return structuredClone(parsed as BridgeHoldRecord[])
  } catch (error) {
    if (errorCode(error) === "ENOENT") return []
    throw error
  }
}

async function writeHoldsAtomicUnlocked(holdsPath: string, records: BridgeHoldRecord[]): Promise<void> {
  await fs.mkdir(path.dirname(holdsPath), { recursive: true })
  const tempPath = path.join(path.dirname(holdsPath), `.${path.basename(holdsPath)}.${randomUUID()}.tmp`)
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(records, null, 2)}\n`, { encoding: "utf8", flag: "wx" })
    await fs.rename(tempPath, holdsPath)
  } finally {
    await fs.unlink(tempPath).catch(() => undefined)
  }
}

export async function readBridgeHolds(holdsPath: string): Promise<BridgeHoldRecord[]> {
  return readHoldsUnlocked(holdsPath)
}

export async function appendBridgeHold(
  holdsPath: string,
  draft: Omit<BridgeHoldRecord, "holdId" | "status" | "createdAt" | "updatedAt">,
  now: () => Date = () => new Date(),
): Promise<BridgeHoldRecord> {
  return withFileLock(holdsPath, async () => {
    const existing = await readHoldsUnlocked(holdsPath)
    const ts = toIsoSecondsBeijing(now())
    const record: BridgeHoldRecord = {
      ...draft,
      holdId: `HOLD-${ts.slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8)}`,
      status: "pending_human",
      createdAt: ts,
      updatedAt: ts,
    }
    const next = [record, ...existing]
    await writeHoldsAtomicUnlocked(holdsPath, next)
    return record
  })
}

export async function updateBridgeHold(
  holdsPath: string,
  holdId: string,
  updater: (current: BridgeHoldRecord) => BridgeHoldRecord,
): Promise<BridgeHoldRecord | null> {
  return withFileLock(holdsPath, async () => {
    const existing = await readHoldsUnlocked(holdsPath)
    const index = existing.findIndex((item) => item.holdId === holdId)
    if (index < 0) return null
    const updated = updater(existing[index]!)
    const next = existing.map((item, idx) => (idx === index ? updated : item))
    await writeHoldsAtomicUnlocked(holdsPath, next)
    return updated
  })
}
