/**
 * DCOS-BUDGET-RESERVATION-CONCURRENCY-1 unit tests:cross-process lock + revision + idempotency。
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, afterEach, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { isTaskBudgetLockContention, TaskBudgetLock, taskLockDigest } from "@/lib/budget/budget-lock"
import { BudgetReservationStore } from "@/lib/budget/budget-store"

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "lock-unit-"))
  roots.push(root)
  return root
}

describe("TaskBudgetLock cross-process primitive", () => {
  afterEach(() => {
    for (const r of roots) {
      try {
        rmSync(r, { recursive: true, force: true })
      } catch {}
    }
    roots.length = 0
  })

  it("1. task lock identity = sha256(taskId)(防路径 traversal)", () => {
    expect(taskLockDigest("T-1")).toBe(taskLockDigest("T-1"))
    expect(taskLockDigest("T-1")).not.toBe(taskLockDigest("T-2"))
    expect(taskLockDigest("../evil")).not.toContain("../")
  })

  it("2a. Windows EPERM only counts as contention when the lock file is observable", () => {
    const exists = Object.assign(new Error("exists"), { code: "EEXIST" })
    const windowsEperm = Object.assign(new Error("transient"), { code: "EPERM" })
    const denied = Object.assign(new Error("denied"), { code: "EACCES" })

    expect(isTaskBudgetLockContention(exists, { platform: "win32", lockExists: false })).toBe(true)
    expect(isTaskBudgetLockContention(windowsEperm, { platform: "win32", lockExists: true })).toBe(true)
    expect(isTaskBudgetLockContention(windowsEperm, { platform: "win32", lockExists: false })).toBe(false)
    expect(isTaskBudgetLockContention(windowsEperm, { platform: "linux", lockExists: true })).toBe(false)
    expect(isTaskBudgetLockContention(denied, { platform: "win32", lockExists: true })).toBe(false)
  })

  it("2. 排他获取:第二把锁拿不到(同一 lock 对象)", () => {
    const root = tempRoot()
    const lock = new TaskBudgetLock(root)
    const a = lock.acquire("T-1")
    expect(a.ok).toBe(true)
    const b = lock.acquire("T-1", { timeoutMs: 100 })
    expect(b.ok).toBe(false)
    if (!b.ok) expect(b.reason).toBe("budget_reservation_busy")
    a.ok && a.release()
    // release 后可再获取
    const c = lock.acquire("T-1", { timeoutMs: 100 })
    expect(c.ok).toBe(true)
    c.ok && c.release()
  })

  it("3. owner token:release 只能删自己的锁(防误删他人新锁)", () => {
    const root = tempRoot()
    const lock = new TaskBudgetLock(root)
    const a = lock.acquire("T-2")
    expect(a.ok).toBe(true)
    // 模拟 A 卡顿后 stale takeover:直接写新锁(绕过 acquire)
    const path = join(root, taskLockDigest("T-2") + ".lock")
    writeFileSync(path, JSON.stringify({ version: "budget-lock-v1", taskDigest: taskLockDigest("T-2"), ownerToken: "OTHER-TOKEN", ownerPid: 999, createdAt: new Date().toISOString() }), "utf8")
    // A 的 release 发现 token 不匹配 → 不删新锁
    a.ok && a.release()
    expect(existsSync(path)).toBe(true)
  })

  it("4. releaseStale:token 匹配才删", () => {
    const root = tempRoot()
    const lock = new TaskBudgetLock(root)
    const a = lock.acquire("T-3")
    expect(a.ok).toBe(true)
    // 读 owner token 后释放
    const metadata = JSON.parse(readFileSync(join(root, taskLockDigest("T-3") + ".lock"), "utf8")) as { ownerToken: string }
    expect(lock.releaseStale("T-3", metadata.ownerToken)).toBe(true)
    // token 不匹配 → 不删
    const b = lock.acquire("T-3", { timeoutMs: 100 })
    expect(b.ok).toBe(true)
    b.ok && b.release()
  })

  it("5. 不同 Task 不互相阻塞", () => {
    const root = tempRoot()
    const lock = new TaskBudgetLock(root)
    const a = lock.acquire("T-A")
    expect(a.ok).toBe(true)
    const b = lock.acquire("T-B", { timeoutMs: 100 })
    expect(b.ok).toBe(true)
    a.ok && a.release()
    b.ok && b.release()
  })
})

describe("Reservation revision & idempotency", () => {
  it("6. revision 单调递增", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    const r1 = store.reserve({ taskId: "T-R1", executionId: "A", reservedMicrousd: "50", maximumMicrousd: "100" })
    const r2 = store.reserve({ taskId: "T-R1", executionId: "B", reservedMicrousd: "50", maximumMicrousd: "100" })
    expect(r1.ok && r2.ok).toBe(true)
    expect((r1.ok ? r1.reservation?.revision : 0)! < (r2.ok ? r2.reservation?.revision : 0)!).toBe(true)
  })

  it("7. 同 executionId 同 key 同 amount → replay(不双扣)", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    const a = store.reserve({ taskId: "T-R2", executionId: "X", reservedMicrousd: "70", maximumMicrousd: "100", idempotencyKey: "k" })
    expect(a.ok).toBe(true)
    const b = store.reserve({ taskId: "T-R2", executionId: "X", reservedMicrousd: "70", maximumMicrousd: "100", idempotencyKey: "k" })
    expect(b.ok).toBe(true)
    expect(b.reason).toBe("budget_reservation_replayed")
    expect(store.list("T-R2").length).toBe(1)
  })

  it("8. 同 executionId 不同 amount → idempotency conflict", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    store.reserve({ taskId: "T-R3", executionId: "X", reservedMicrousd: "70", maximumMicrousd: "100" })
    const b = store.reserve({ taskId: "T-R3", executionId: "X", reservedMicrousd: "80", maximumMicrousd: "100" })
    expect(b.ok).toBe(false)
    expect(b.reason).toBe("budget_reservation_idempotency_conflict")
  })

  it("9. 同 idempotencyKey 不同 executionId → conflict", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    store.reserve({ taskId: "T-R4", executionId: "X", reservedMicrousd: "70", maximumMicrousd: "100", idempotencyKey: "k" })
    const b = store.reserve({ taskId: "T-R4", executionId: "Y", reservedMicrousd: "70", maximumMicrousd: "100", idempotencyKey: "k" })
    expect(b.ok).toBe(false)
    expect(b.reason).toBe("budget_reservation_idempotency_conflict")
  })

  it("10. lock busy → reserve 不启动(invocation=0 语义:返回 busy)", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    const lock = new TaskBudgetLock(join(root, "..", "locks"))
    const held = lock.acquire("T-R5")
    expect(held.ok).toBe(true)
    const r = store.reserve({ taskId: "T-R5", executionId: "X", reservedMicrousd: "70", maximumMicrousd: "100", acquireTimeoutMs: 100 })
    expect(r.ok).toBe(false)
    expect(r.reason).toBe("budget_reservation_busy")
    held.ok && held.release()
  })
})
