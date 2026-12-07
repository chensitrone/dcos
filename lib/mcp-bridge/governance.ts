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
  verifiedIdentity?: {
    tokenId: string
    instanceId: string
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

export interface ReclaimHookContext {
  lockPath: string
  observedLockId: string | null
  observedMtimeMs: number
}

export interface FileLockLeaseContext {
  lockId: string
  signal: AbortSignal
}

export interface FileLockOptions {
  timeoutMs?: number
  retryDelayMs?: number
  staleMs?: number
  /**
   * Optional internal/test hook invoked inside `.reclaim` after staleness checks pass
   * and immediately before re-statting `lockPath` to commit reclamation.
   */
  onBeforeReclaimCommit?: (ctx: ReclaimHookContext) => Promise<void> | void
  /**
   * Optional internal/test hook invoked immediately after pre-stage stat check passes
   * and right before `fs.rename(lockPath, stagedPath)`.
   */
  onBeforeStageRename?: (ctx: ReclaimHookContext) => Promise<void> | void
  /**
   * Optional internal/test callback invoked when reclamation is aborted because the
   * lock holder refreshed `mtimeMs` concurrently.
   */
  onReclaimAbortedByHeartbeat?: (
    ctx: ReclaimHookContext & { latestMtimeMs: number; stage: "pre_rename" | "post_rename" },
  ) => Promise<void> | void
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

interface LockFilePayload {
  lockId: string
  pid: number
  createdAt: number
  heartbeatAt?: number
}

function parseLockPayload(raw: string): LockFilePayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.lockId === "string" &&
      parsed.lockId.length > 0 &&
      typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      typeof parsed.createdAt === "number" &&
      Number.isFinite(parsed.createdAt)
    ) {
      return {
        lockId: parsed.lockId,
        pid: parsed.pid,
        createdAt: parsed.createdAt,
        heartbeatAt:
          typeof parsed.heartbeatAt === "number" && Number.isFinite(parsed.heartbeatAt)
            ? parsed.heartbeatAt
            : parsed.createdAt,
      }
    }
    return null
  } catch {
    return null
  }
}

function isLockContentionError(error: unknown): boolean {
  const code = errorCode(error)
  if (code === "EEXIST") return true
  return process.platform === "win32" && (code === "EPERM" || code === "EACCES")
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = errorCode(error)
    if (code === "EPERM") return true
    if (code === "ESRCH") return false
    return false
  }
}

async function unlinkWithRetry(filePath: string, maxAttempts = 5): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.unlink(filePath)
      return
    } catch (error) {
      const code = errorCode(error)
      if (code === "ENOENT") return
      if (attempt < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        await sleep(5 * attempt)
        continue
      }
      return
    }
  }
}

async function restoreStagedLockAtomically(
  stagedPath: string,
  lockPath: string,
  stagedRaw: string,
  stagedMtimeMs: number,
): Promise<void> {
  try {
    await fs.link(stagedPath, lockPath)
  } catch (error) {
    if (errorCode(error) !== "EEXIST") {
      try {
        await fs.writeFile(lockPath, stagedRaw, { encoding: "utf8", flag: "wx" })
        const restoredDate = new Date(stagedMtimeMs)
        await fs.utimes(lockPath, restoredDate, restoredDate).catch(() => undefined)
      } catch {
        // Another contender already created a fresh lock at `lockPath`; never clobber it.
      }
    }
  } finally {
    await unlinkWithRetry(stagedPath)
  }
}

/**
 * Attempts mutually-exclusive reclamation of a suspected stale lock using `${lockPath}.reclaim`.
 * Eliminates both the `stat -> unlink` TOCTOU race and the `check -> heartbeat -> delete` race
 * via pre-stage `mtimeMs` re-verification plus `fs.rename(lockPath, stagedPath)` atomic isolation.
 * Returns `true` if `lockPath` disappeared or was safely reclaimed (caller may retry immediately).
 */
async function tryReclaimStaleLock(
  lockPath: string,
  staleMs: number,
  options: FileLockOptions,
): Promise<boolean> {
  let preObservedMtimeMs: number
  let preObservedCtimeMs: number
  try {
    const stat = await fs.stat(lockPath)
    const observedAgeMs = Date.now() - stat.mtimeMs
    if (observedAgeMs <= staleMs) return false
    preObservedMtimeMs = stat.mtimeMs
    preObservedCtimeMs = stat.ctimeMs
  } catch (error) {
    return errorCode(error) === "ENOENT"
  }

  let preObservedLockId: string | null = null
  try {
    const raw = await fs.readFile(lockPath, "utf8")
    const observed = parseLockPayload(raw)
    const currentAgeMs = Date.now() - preObservedMtimeMs
    const reclaimable =
      observed === null || !isProcessAlive(observed.pid) || currentAgeMs > staleMs * 3
    if (!reclaimable) return false
    preObservedLockId = observed?.lockId ?? null
  } catch (error) {
    return errorCode(error) === "ENOENT"
  }

  const reclaimLockPath = `${lockPath}.reclaim`
  const reclaimLockId = randomUUID()
  const reclaimPayload = JSON.stringify({
    lockId: reclaimLockId,
    pid: process.pid,
    createdAt: Date.now(),
  })

  try {
    await fs.writeFile(reclaimLockPath, reclaimPayload, { encoding: "utf8", flag: "wx" })
  } catch (reclaimErr) {
    if (isLockContentionError(reclaimErr)) {
      // Recover if a previous reclaimer process died while holding `.reclaim`.
      try {
        const rStat = await fs.stat(reclaimLockPath)
        const rAgeMs = Date.now() - rStat.mtimeMs
        if (rAgeMs > staleMs) {
          const rRaw = await fs.readFile(reclaimLockPath, "utf8")
          const rParsed = parseLockPayload(rRaw)
          if (rParsed === null || !isProcessAlive(rParsed.pid) || rAgeMs > staleMs * 3) {
            if (rParsed?.lockId) {
              const rVerify = parseLockPayload(await fs.readFile(reclaimLockPath, "utf8"))
              if (rVerify?.lockId === rParsed.lockId) {
                await unlinkWithRetry(reclaimLockPath)
              }
            } else if (rAgeMs > staleMs * 3) {
              await unlinkWithRetry(reclaimLockPath)
            }
          }
        }
      } catch {
        // Concurrent release of `.reclaim`; ignore.
      }
      return false
    }
    throw reclaimErr
  }

  const stagedPath = `${lockPath}.staged.${reclaimLockId}`
  let stagedIsolated = false

  try {
    const verifyStat = await fs.stat(lockPath)
    const verifyAgeMs = Date.now() - verifyStat.mtimeMs
    if (verifyAgeMs <= staleMs) return false

    const verifyRaw = await fs.readFile(lockPath, "utf8")
    const verifyParsed = parseLockPayload(verifyRaw)

    const sameLockIdentity =
      preObservedLockId !== null
        ? verifyParsed !== null && verifyParsed.lockId === preObservedLockId
        : verifyParsed === null &&
          verifyStat.mtimeMs === preObservedMtimeMs &&
          verifyStat.ctimeMs === preObservedCtimeMs

    if (!sameLockIdentity) return false

    const holderGoneOrHardExpired =
      verifyParsed === null || !isProcessAlive(verifyParsed.pid) || verifyAgeMs > staleMs * 3
    if (!holderGoneOrHardExpired) return false

    const observedMtimeMs = verifyStat.mtimeMs
    const observedCtimeMs = verifyStat.ctimeMs
    const observedLockId = verifyParsed?.lockId ?? null
    const hookCtx: ReclaimHookContext = {
      lockPath,
      observedLockId,
      observedMtimeMs,
    }

    if (options.onBeforeReclaimCommit) {
      await options.onBeforeReclaimCommit(hookCtx)
    }

    // Re-stat immediately before staging: if the holder renewed its lease (`mtimeMs` changed),
    // abort reclamation without touching `lockPath`.
    const preStageStat = await fs.stat(lockPath)
    if (preStageStat.mtimeMs !== observedMtimeMs || Date.now() - preStageStat.mtimeMs <= staleMs) {
      await options.onReclaimAbortedByHeartbeat?.({
        ...hookCtx,
        latestMtimeMs: preStageStat.mtimeMs,
        stage: "pre_rename",
      })
      return false
    }

    if (options.onBeforeStageRename) {
      await options.onBeforeStageRename(hookCtx)
    }

    // Atomically isolate `lockPath` -> `stagedPath` so no further in-place `utimes` can race unlink.
    try {
      await fs.rename(lockPath, stagedPath)
      stagedIsolated = true
    } catch (renameErr) {
      if (errorCode(renameErr) === "ENOENT") return true
      return false
    }

    const stagedStat = await fs.stat(stagedPath)
    const stagedRaw = await fs.readFile(stagedPath, "utf8")
    const stagedParsed = parseLockPayload(stagedRaw)

    const stagedSameIdentity =
      observedLockId !== null
        ? stagedParsed !== null && stagedParsed.lockId === observedLockId
        : stagedParsed === null && stagedStat.ctimeMs === observedCtimeMs

    if (
      !stagedSameIdentity ||
      stagedStat.mtimeMs !== observedMtimeMs ||
      Date.now() - stagedStat.mtimeMs <= staleMs
    ) {
      await restoreStagedLockAtomically(stagedPath, lockPath, stagedRaw, stagedStat.mtimeMs)
      stagedIsolated = false
      if (stagedSameIdentity) {
        await options.onReclaimAbortedByHeartbeat?.({
          ...hookCtx,
          latestMtimeMs: stagedStat.mtimeMs,
          stage: "post_rename",
        })
      }
      return false
    }

    await unlinkWithRetry(stagedPath)
    stagedIsolated = false
    return true
  } catch (error) {
    return errorCode(error) === "ENOENT"
  } finally {
    if (stagedIsolated) {
      await unlinkWithRetry(stagedPath)
    }
    try {
      const rawReclaim = await fs.readFile(reclaimLockPath, "utf8")
      const parsedReclaim = parseLockPayload(rawReclaim)
      if (parsedReclaim?.lockId === reclaimLockId) {
        await unlinkWithRetry(reclaimLockPath)
      }
    } catch {
      // Reclaim lock already cleaned up.
    }
  }
}

/**
 * Cross-process atomic file lock using exclusive creation (`wx`), active lease renewal,
 * and mutually-exclusive stale-lock reclamation (`${lockPath}.reclaim`).
 * Shared by court-board store and MCP bridge so concurrent processes serialize cleanly.
 */
export async function withFileLock<T>(
  targetPath: string,
  fn: (lease: FileLockLeaseContext) => Promise<T>,
  options: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_LOCK_RETRY_DELAY_MS
  const staleMs = Math.max(50, options.staleMs ?? DEFAULT_LOCK_STALE_MS)
  const resolvedTarget = path.resolve(targetPath)
  const lockPath = path.join(path.dirname(resolvedTarget), `.${path.basename(resolvedTarget)}.lock`)
  const reclaimLockPath = `${lockPath}.reclaim`
  const lockId = randomUUID()
  const deadline = Date.now() + timeoutMs

  await fs.mkdir(path.dirname(lockPath), { recursive: true })

  let acquired = false
  while (!acquired) {
    const nowMs = Date.now()
    const payload = JSON.stringify({
      lockId,
      pid: process.pid,
      createdAt: nowMs,
      heartbeatAt: nowMs,
    })
    try {
      await fs.writeFile(lockPath, payload, { encoding: "utf8", flag: "wx" })
      acquired = true
      break
    } catch (error) {
      if (!isLockContentionError(error)) throw error

      const reclaimedOrReleased = await tryReclaimStaleLock(lockPath, staleMs, options)
      if (reclaimedOrReleased) {
        continue
      }

      if (Date.now() >= deadline) {
        throw new Error(`获取文件并发锁超时（${path.basename(resolvedTarget)}），请稍后重试。`)
      }
      const jitterMs = Math.floor(Math.random() * Math.max(2, Math.min(10, retryDelayMs)))
      const sleepMs = Math.min(retryDelayMs + jitterMs, Math.max(1, deadline - Date.now()))
      await sleep(sleepMs)
    }
  }

  const leaseAbortController = new AbortController()
  let leaseActive = true
  let pendingHeartbeat: Promise<void> | null = null
  const heartbeatIntervalMs = Math.max(50, Math.floor(staleMs / 3))
  const heartbeatTimer = setInterval(() => {
    if (!leaseActive || pendingHeartbeat) return
    pendingHeartbeat = (async () => {
      try {
        let raw: string | null = null
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            raw = await fs.readFile(lockPath, "utf8")
            break
          } catch (readErr) {
            if (errorCode(readErr) === "ENOENT" && attempt < 2) {
              const reclaimBusy = await fs
                .access(reclaimLockPath)
                .then(() => true)
                .catch(() => false)
              if (reclaimBusy) {
                await sleep(5)
                continue
              }
            }
            break
          }
        }
        if (!leaseActive) return
        if (raw === null) {
          leaseAbortController.abort(
            new Error(`文件并发锁租约已失效（${path.basename(resolvedTarget)}）。`),
          )
          return
        }
        const parsed = parseLockPayload(raw)
        if (parsed?.lockId !== lockId) {
          leaseAbortController.abort(
            new Error(`文件并发锁所有权已变更（${path.basename(resolvedTarget)}）。`),
          )
          return
        }
        const now = new Date()
        await fs.utimes(lockPath, now, now)
      } catch {
        // Ignore transient errors if lock is already being released.
      } finally {
        pendingHeartbeat = null
      }
    })()
  }, heartbeatIntervalMs)
  heartbeatTimer.unref?.()

  try {
    return await fn({ lockId, signal: leaseAbortController.signal })
  } finally {
    leaseActive = false
    clearInterval(heartbeatTimer)
    const inflightHeartbeat = pendingHeartbeat as Promise<void> | null
    if (inflightHeartbeat) {
      await inflightHeartbeat.catch(() => undefined)
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const raw = await fs.readFile(lockPath, "utf8")
        const parsed = parseLockPayload(raw)
        if (parsed?.lockId === lockId) {
          await unlinkWithRetry(lockPath)
        }
        break
      } catch (releaseErr) {
        if (errorCode(releaseErr) === "ENOENT" && attempt < 3) {
          const reclaimBusy = await fs
            .access(reclaimLockPath)
            .then(() => true)
            .catch(() => false)
          if (reclaimBusy) {
            await sleep(5)
            continue
          }
        }
        break
      }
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

export const PROTECTED_GOVERNANCE_PATHS = [
  "lib/mcp-bridge/**",
  "lib/dcos-operator-auth.ts",
  "lib/dcos-api-auth.ts",
  "lib/court-board-state.ts",
  "SECURITY.md",
  "ROADMAP.md",
  "AGENTS.md",
  "CLAUDE.md",
  ".github/workflows/**",
  "data/rules.json",
  "data/principles.json",
  "data/officials.json",
  "tests/conformance/**",
  ".data/identity-revocations.json",
  ".env",
  ".env.*",
] as const

export interface GovernanceSelfProtectionMatch {
  protected: boolean
  matchedPattern?: (typeof PROTECTED_GOVERNANCE_PATHS)[number]
  normalizedRepoPath?: string
}

function matchesRepoRelativeGovernancePattern(
  normalizedLowerRelPath: string,
): (typeof PROTECTED_GOVERNANCE_PATHS)[number] | undefined {
  if (!normalizedLowerRelPath || normalizedLowerRelPath.startsWith("../") || normalizedLowerRelPath === "..") {
    return undefined
  }
  if (normalizedLowerRelPath === "lib/mcp-bridge" || normalizedLowerRelPath.startsWith("lib/mcp-bridge/")) {
    return "lib/mcp-bridge/**"
  }
  if (normalizedLowerRelPath === "lib/dcos-operator-auth.ts") {
    return "lib/dcos-operator-auth.ts"
  }
  if (normalizedLowerRelPath === "lib/dcos-api-auth.ts") {
    return "lib/dcos-api-auth.ts"
  }
  if (normalizedLowerRelPath === "lib/court-board-state.ts") {
    return "lib/court-board-state.ts"
  }
  if (normalizedLowerRelPath === "security.md") {
    return "SECURITY.md"
  }
  if (normalizedLowerRelPath === "roadmap.md") {
    return "ROADMAP.md"
  }
  if (normalizedLowerRelPath === "agents.md") {
    return "AGENTS.md"
  }
  if (normalizedLowerRelPath === "claude.md") {
    return "CLAUDE.md"
  }
  if (normalizedLowerRelPath === ".github/workflows" || normalizedLowerRelPath.startsWith(".github/workflows/")) {
    return ".github/workflows/**"
  }
  if (normalizedLowerRelPath === "data/rules.json") {
    return "data/rules.json"
  }
  if (normalizedLowerRelPath === "data/principles.json") {
    return "data/principles.json"
  }
  if (normalizedLowerRelPath === "data/officials.json") {
    return "data/officials.json"
  }
  if (normalizedLowerRelPath === "tests/conformance" || normalizedLowerRelPath.startsWith("tests/conformance/")) {
    return "tests/conformance/**"
  }
  const baseName = normalizedLowerRelPath.split("/").at(-1) ?? ""
  if (
    normalizedLowerRelPath === ".data/identity-revocations.json" ||
    baseName === "identity-revocations.json"
  ) {
    return ".data/identity-revocations.json"
  }
  if (normalizedLowerRelPath === ".env" || baseName === ".env") {
    return ".env"
  }
  if (normalizedLowerRelPath.startsWith(".env.") || baseName.startsWith(".env.")) {
    return ".env.*"
  }
  return undefined
}

/**
 * Checks whether a candidate path (direct repo-relative, absolute, or `..` traversal from `baseDir`)
 * resolves to a protected DCOS governance rule, auth boundary, CI workflow, or conformance file.
 */
export function matchProtectedGovernancePath(
  candidatePath: string,
  options?: { repoRoot?: string; baseDir?: string },
): GovernanceSelfProtectionMatch {
  const trimmed = candidatePath.trim()
  if (!trimmed) return { protected: false }

  const repoRoot = path.resolve(options?.repoRoot ?? process.cwd())
  const rootsToCheck = [repoRoot]
  if (options?.baseDir) {
    rootsToCheck.push(path.resolve(options.baseDir))
  }

  // Also check raw slash-normalized string (and leading `../` traversal stripped) when caller
  // passes relative or upward-traversal paths like `.github/workflows/ci.yml` or `../../data/rules.json`.
  const directCleaned = trimmed
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "")
  for (const candidate of [directCleaned, directCleaned.replace(/^(?:\.\.\/)+/, "")]) {
    const directMatch = matchesRepoRelativeGovernancePattern(candidate.toLowerCase())
    if (directMatch) {
      return {
        protected: true,
        matchedPattern: directMatch,
        normalizedRepoPath: candidate,
      }
    }
  }

  for (const base of rootsToCheck) {
    const resolvedCandidate = path.resolve(base, trimmed)
    const relToRepo = path.relative(repoRoot, resolvedCandidate).replace(/\\/g, "/")
    const matched = matchesRepoRelativeGovernancePattern(relToRepo.toLowerCase())
    if (matched) {
      return {
        protected: true,
        matchedPattern: matched,
        normalizedRepoPath: relToRepo,
      }
    }
  }

  return { protected: false }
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
