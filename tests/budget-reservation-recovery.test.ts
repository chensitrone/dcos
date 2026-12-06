/**
 * DCOS-BUDGET-RESERVATION-CONCURRENCY-1 crash recovery tests。
 * Crash Case 3/5/6:reserve 后 dispatch 前(no-invocation→release)、started 后(保留 exposure)、result 后(exactly-once settle)。
 * recovery 基于 dispatch lifecycle 事实,不基于 TTL。
 */
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, afterEach, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { BudgetReservationStore } from "@/lib/budget/budget-store"
import { deriveRemainingBudget, activeReservationsSum } from "@/lib/budget/budget-ledger"

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "rec-budget-"))
  roots.push(root)
  return root
}

describe("DCOS-BUDGET-RESERVATION-CONCURRENCY-1 crash recovery", () => {
  afterEach(() => {
    for (const r of roots) {
      try {
        rmSync(r, { recursive: true, force: true })
      } catch {}
    }
    roots.length = 0
  })

  it("RC1. crash-after-reserve + 无 dispatch 记录 → 可安全 release(no-invocation 可证明)", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    const r = store.reserve({ taskId: "T-RC1", executionId: "A", reservedMicrousd: "70", maximumMicrousd: "100" })
    expect(r.ok).toBe(true)
    // 模拟 crash 后 restart:dispatch store 无记录(no prepared/started)→ 可证明 no-invocation → release
    const dispatchExists = false // 本测试无 dispatch store → no-invocation
    if (!dispatchExists) {
      const released = store.settle("T-RC1", "A", "released")
      expect(released.ok).toBe(true)
    }
    const after = store.list("T-RC1").find((x) => x.executionId === "A")
    expect(after?.status).toBe("released")
    // release 后 remaining 恢复
    const reserved = activeReservationsSum(store.list("T-RC1"))
    expect(deriveRemainingBudget({ maximumMicrousd: "100", activeReservationsMicrousd: reserved })).toBe("100")
  })

  it("RC2. crash-after-start → 不自动释放(保留 uncertain exposure)", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    store.reserve({ taskId: "T-RC2", executionId: "A", reservedMicrousd: "70", maximumMicrousd: "100" })
    // 模拟 crash 后 restart:dispatch started 但无 result → outcome_uncertain → mark uncertain(不 release)
    const uncertain = store.markUncertain("T-RC2", "A")
    expect(uncertain.ok).toBe(true)
    const after = store.list("T-RC2").find((x) => x.executionId === "A")
    expect(after?.status).toBe("uncertain")
    // exposure 保留:uncertain 计入占用
    const exposure = activeReservationsSum(store.list("T-RC2"))
    expect(deriveRemainingBudget({ maximumMicrousd: "100", activeReservationsMicrousd: exposure })).toBe("30")
  })

  it("RC3. crash-after-result → restart exactly-once settlement(重复 settle 不双扣)", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    store.reserve({ taskId: "T-RC3", executionId: "A", reservedMicrousd: "70", maximumMicrousd: "100" })
    // restart:cost evidence 存在 actual=50 → settle consumed
    const c1 = store.settle("T-RC3", "A", "consumed", "50")
    expect(c1.ok).toBe(true)
    // 再次 settle(restart 重放)→ idempotent,不双扣
    const c2 = store.settle("T-RC3", "A", "consumed", "50")
    expect(c2.ok).toBe(true)
    expect(c2.reason).toBe("budget_reservation_consumed")
    // 冲突金额 → conflict
    const c3 = store.settle("T-RC3", "A", "consumed", "80")
    expect(c3.ok).toBe(false)
    expect(c3.reason).toBe("budget_reservation_consume_conflict")
    // 最终花费 50(不双扣)
    const after = store.list("T-RC3").find((x) => x.executionId === "A")
    expect(after?.reservedMicrousd).toBe("50")
  })

  it("RC4. consumed→released 非法回退 fail closed;released→reserved 非法", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    store.reserve({ taskId: "T-RC4", executionId: "A", reservedMicrousd: "50", maximumMicrousd: "100" })
    store.settle("T-RC4", "A", "consumed", "50")
    // consumed → reserved 非法
    const back = store.reserve({ taskId: "T-RC4", executionId: "A", reservedMicrousd: "50", maximumMicrousd: "100", idempotencyKey: "x" })
    expect(back.ok).toBe(false)
    // consumed → released 非法(mutateStatus 拒绝)
    const r = (store as unknown as { mutateStatus: (i: { taskId: string; executionId: string; nextStatus: "consumed" | "released" | "uncertain" }) => { ok: boolean; reason: string } }).mutateStatus({
      taskId: "T-RC4",
      executionId: "A",
      nextStatus: "released",
    })
    expect(r.ok).toBe(false)
    expect(r.reason).toBe("budget_reservation_state_conflict")
  })

  it("RC5. actual > reserved 记录真实(不截断为 reserved)", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    store.reserve({ taskId: "T-RC5", executionId: "A", reservedMicrousd: "50", maximumMicrousd: "100" })
    store.settle("T-RC5", "A", "consumed", "120")
    const after = store.list("T-RC5").find((x) => x.executionId === "A")
    expect(after?.reservedMicrousd).toBe("120") // 真实花费
    expect(deriveRemainingBudget({ maximumMicrousd: "100", confirmedSpentMicrousd: "120" })).toBe("0") // overrun 不截断
  })

  it("RC6. recovery 幂等:同一 reservation 重复 recovery 不重复 release/consume", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    store.reserve({ taskId: "T-RC6", executionId: "A", reservedMicrousd: "70", maximumMicrousd: "100" })
    store.settle("T-RC6", "A", "released")
    // restart 再次跑 recovery(重复 release)→ idempotent
    const again = store.settle("T-RC6", "A", "released")
    expect(again.ok).toBe(true)
    expect(again.reason).toBe("budget_reservation_released")
  })

  /** 更新 RC7 测试断言(corrupt → fail closed,不覆盖) */
  it("RC7. corrupt financial state → fail closed(不自动当 0 继续,不覆盖)", () => {
    const root = tempRoot()
    writeFileSync(join(root, "financial-T-RC7.json"), "{corrupt", "utf8")
    const store = new BudgetReservationStore(root)
    const r = store.reserve({ taskId: "T-RC7", executionId: "A", reservedMicrousd: "70", maximumMicrousd: "100" })
    expect(r.ok).toBe(false)
    expect(r.reason).toBe("budget_reservation_state_corrupt")
    // corrupt 文件保留(不自动删除)
    const raw = readFileSync(join(root, "financial-T-RC7.json"), "utf8")
    expect(raw).toContain("{corrupt")
  })

  it("VERIFY-B. authoritative accounting:consumed full actual 计入 remaining(actual>reserved 不截断,预算不错误恢复)", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    // budget=100,A reserve 70 → settle consumed 90(actual>reserved 不截断)
    const a = store.reserve({ taskId: "T-VB", executionId: "A", reservedMicrousd: "70", maximumMicrousd: "100" })
    expect(a.ok).toBe(true)
    const settle = store.settle("T-VB", "A", "consumed", "90")
    expect(settle.ok).toBe(true)
    // B reserve 30:available = 100 - 90(consumed full actual) - 0 = 10 → 拒
    //   (若 consumed 不计入 spent,available=30,B 会错误通过 → 预算恢复 90 被双花)
    const b = store.reserve({ taskId: "T-VB", executionId: "B", reservedMicrousd: "30", maximumMicrousd: "100" })
    expect(b.ok).toBe(false)
    expect(b.ok || b.reason).toBe("budget_reservation_conflict")
    // C reserve 10:available = 100-90-0 = 10 → 通过
    const c = store.reserve({ taskId: "T-VB", executionId: "C", reservedMicrousd: "10", maximumMicrousd: "100" })
    expect(c.ok).toBe(true)
  })

  it("VERIFY-C. under-reservation 显式进入 budget accounting:actual 100 > reserved 90 → consumed=100,remaining 扣 100", () => {
    const root = tempRoot()
    const store = new BudgetReservationStore(root)
    store.reserve({ taskId: "T-VC", executionId: "A", reservedMicrousd: "90", maximumMicrousd: "200" })
    const settle = store.settle("T-VC", "A", "consumed", "100") // actual=100 > reserved=90
    expect(settle.ok).toBe(true)
    const after = store.list("T-VC").find((r) => r.executionId === "A")
    expect(after?.reservedMicrousd).toBe("100") // full actual,不截断为 90
    // 后续 reserve:available = 200 - 100 = 100(remaining 用 full actual spend,不按 reserved 90 释放)
    const next = store.reserve({ taskId: "T-VC", executionId: "B", reservedMicrousd: "110", maximumMicrousd: "200" })
    expect(next.ok).toBe(false) // 若只扣 90,110 会通过 → 错误释放 10
    const okNext = store.reserve({ taskId: "T-VC", executionId: "C", reservedMicrousd: "100", maximumMicrousd: "200" })
    expect(okNext.ok).toBe(true) // 100 = 200-100
  })
})
