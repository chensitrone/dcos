/**
 * Task-level cross-process budget lock（DCOS-BUDGET-RESERVATION-CONCURRENCY-1）。
 *
 * 原则:
 *  - 跨进程排他:open(path, "wx")(O_CREAT|O_EXCL)原子创建,不是 exists+write(TOCTOU)。
 *  - lock 是 synchronization primitive,不是 financial truth。
 *  - ownerToken:release 只能删自己 token 匹配的锁(防误删他人锁)。
 *  - bounded retry + timeout → budget_reservation_busy(不无限挂 Router)。
 *  - stale lock 由 recovery 流程显式处理(owner token 校验),不自动随意 takeover。
 */
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, closeSync } from "node:fs"
import { join } from "node:path"

export const BUDGET_LOCK_VERSION = "budget-lock-v1"
/** lock 获取 bounded timeout。 */
export const BUDGET_LOCK_ACQUIRE_TIMEOUT_MS = 3_000
/** retry 间隔。 */
export const BUDGET_LOCK_RETRY_INTERVAL_MS = 25
/** 最大 retry 次数(3s / 25ms = 120 次)。 */
export const BUDGET_LOCK_MAX_RETRIES = Math.floor(BUDGET_LOCK_ACQUIRE_TIMEOUT_MS / BUDGET_LOCK_RETRY_INTERVAL_MS)

export type BudgetLockMetadata = {
  version: string
  taskDigest: string
  ownerToken: string
  ownerPid: number
  createdAt: string
}

export type BudgetLockResult =
  | { ok: true; release: () => void }
  | { ok: false; reason: "budget_reservation_busy" | "budget_reservation_state_corrupt" }

/** Windows may surface an existing exclusive lock as EPERM instead of EEXIST. */
export function isTaskBudgetLockContention(
  error: unknown,
  options: { platform?: NodeJS.Platform; lockExists?: boolean } = {},
): boolean {
  const code = (error as NodeJS.ErrnoException).code
  if (code === "EEXIST") return true
  return (options.platform ?? process.platform) === "win32"
    && code === "EPERM"
    && options.lockExists === true
}

/** sha256(taskId) 防路径 traversal。 */
export function taskLockDigest(taskId: string): string {
  return createHash("sha256").update(taskId).digest("hex")
}

export class TaskBudgetLock {
  constructor(private readonly root: string) {}

  lockPath(taskId: string): string {
    return join(this.root, taskLockDigest(taskId) + ".lock")
  }

  /** 跨进程排他获取(原子 O_EXCL;bounded retry)。 */
  acquire(taskId: string, options?: { timeoutMs?: number }): BudgetLockResult {
    mkdirSync(this.root, { recursive: true })
    const path = this.lockPath(taskId)
    const timeoutMs = options?.timeoutMs ?? BUDGET_LOCK_ACQUIRE_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    const ownerToken = randomBytes(16).toString("hex")
    const metadata: BudgetLockMetadata = {
      version: BUDGET_LOCK_VERSION,
      taskDigest: taskLockDigest(taskId),
      ownerToken,
      ownerPid: process.pid,
      createdAt: new Date().toISOString(),
    }
    for (;;) {
      try {
        const fd = openSync(path, "wx") // O_CREAT|O_EXCL:原子排他创建
        writeFileSync(fd, JSON.stringify(metadata), "utf8")
        closeSync(fd)
        return {
          ok: true,
          release: () => {
            try {
              // owner token 匹配才删(防误删他人新锁)
              const current = readFileSync(path, "utf8")
              const parsed = JSON.parse(current) as Partial<BudgetLockMetadata>
              if (parsed.ownerToken === ownerToken) {
                rmSync(path, { force: true })
              }
            } catch {
              /* lock 已不存在/不可读 → 忽略 */
            }
          },
        }
      } catch (error) {
        const contention = isTaskBudgetLockContention(error, {
          lockExists: existsSync(path),
        })
        if (!contention) return { ok: false, reason: "budget_reservation_state_corrupt" }
        if (Date.now() > deadline) {
          return { ok: false, reason: "budget_reservation_busy" }
        }
        // bounded retry(不 sleep 无界;短间隔)
        const wait = Math.min(BUDGET_LOCK_RETRY_INTERVAL_MS, Math.max(0, deadline - Date.now()))
        if (wait <= 0) return { ok: false, reason: "budget_reservation_busy" }
        const end = Date.now() + wait
        while (Date.now() < end) {
          /* busy-wait 短间隔 */
        }
      }
    }
  }

  /** 显式 stale lock 清理(仅 recovery 流程使用;owner token 必须匹配才删)。 */
  releaseStale(taskId: string, ownerToken: string): boolean {
    try {
      const path = this.lockPath(taskId)
      const current = readFileSync(path, "utf8")
      const parsed = JSON.parse(current) as Partial<BudgetLockMetadata>
      if (parsed.ownerToken === ownerToken) {
        rmSync(path, { force: true })
        return true
      }
      return false
    } catch {
      return false
    }
  }
}
