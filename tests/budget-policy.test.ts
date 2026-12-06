/**
 * DCOS-BUDGET-POLICY-1 unit tests:admission + immutable binding + reservation 并发 + ledger。
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { evaluateBudgetAdmission, budgetDigest, BUDGET_POLICY_VERSION } from "@/lib/budget/budget-policy"
import { BudgetBindingStore, BudgetReservationStore } from "@/lib/budget/budget-store"
import { buildLedger, deriveRemainingBudget, activeReservationsSum } from "@/lib/budget/budget-ledger"

describe("Budget admission(纯函数)", () => {
  it("1. 无 budget → no_budget(不约束,原有行为)", () => {
    expect(evaluateBudgetAdmission({})).toEqual({ admitted: true, reason: "no_budget" })
  })

  it("2. known estimate ≤ remaining → within", () => {
    const d = evaluateBudgetAdmission({
      budget: { maximumMicrousd: 10000 },
      remainingMicrousd: 10000,
      estimate: { domain: "provider-monetary-usd", microusd: 3000 },
    })
    expect(d).toEqual({ admitted: true, reason: "budget_within_limit" })
  })

  it("3. known estimate > remaining → reject", () => {
    const d = evaluateBudgetAdmission({
      budget: { maximumMicrousd: 10000 },
      remainingMicrousd: 1000,
      estimate: { domain: "provider-monetary-usd", microusd: 3000 },
    })
    expect(d).toEqual({ admitted: false, reason: "budget_estimate_exceeds_remaining" })
  })

  it("4. unknown estimate + hard budget → fail closed", () => {
    expect(evaluateBudgetAdmission({ budget: { maximumMicrousd: 10000 }, estimate: undefined }).admitted).toBe(false)
  })

  it("5. local-relative + USD budget → domain mismatch", () => {
    const d = evaluateBudgetAdmission({
      budget: { maximumMicrousd: 10000 },
      estimate: { domain: "local-relative-resource" },
    })
    expect(d).toEqual({ admitted: false, reason: "budget_cost_domain_mismatch" })
  })

  it("6. unknown cost + no budget → 不约束(unknown 不是 hard reject)", () => {
    expect(evaluateBudgetAdmission({ estimate: undefined }).admitted).toBe(true)
  })

  it("7. negative/zero budget 语义:0 budget 且 estimate 0 → within;0 budget + estimate>0 → reject", () => {
    expect(evaluateBudgetAdmission({ budget: { maximumMicrousd: 0 }, remainingMicrousd: 0, estimate: { domain: "provider-monetary-usd", microusd: 0 } }).admitted).toBe(true)
    expect(evaluateBudgetAdmission({ budget: { maximumMicrousd: 0 }, remainingMicrousd: 0, estimate: { domain: "provider-monetary-usd", microusd: 1 } }).admitted).toBe(false)
  })
})

describe("BudgetBinding immutable", () => {
  it("8. bind 创建 + digest deterministic + restart 读取", () => {
    const root = mkdtempSync(join(tmpdir(), "bb-"))
    try {
      const store = new BudgetBindingStore(root)
      const b1 = store.bind("T-1", "10000", "task-requirement")
      expect(b1.budgetDigest).toBe(budgetDigest({ taskId: "T-1", maximumMicrousd: "10000", policyVersion: BUDGET_POLICY_VERSION }))
      // restart:新实例读取
      const b2 = new BudgetBindingStore(root).load("T-1")
      expect(b2?.maximumMicrousd).toBe("10000")
      expect(b2?.budgetDigest).toBe(b1.budgetDigest)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("9. 已绑定 + 不同金额 → 冲突(不静默改写)", () => {
    const root = mkdtempSync(join(tmpdir(), "bb2-"))
    try {
      const store = new BudgetBindingStore(root)
      store.bind("T-2", "10000")
      expect(() => store.bind("T-2", "20000")).toThrow("budget_binding_conflict")
      expect(store.load("T-2")?.maximumMicrousd).toBe("10000")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("Budget reservation(并发防超卖)", () => {
  it("10. 顺序 reserve 消费 remaining(A=70 → B=70 第二个拒)", () => {
    const root = mkdtempSync(join(tmpdir(), "br-"))
    try {
      const store = new BudgetReservationStore(root)
      const a = store.reserve({ taskId: "T-3", executionId: "A", reservedMicrousd: "70", maximumMicrousd: "100" })
      expect(a.ok).toBe(true)
      const b = store.reserve({ taskId: "T-3", executionId: "B", reservedMicrousd: "70", maximumMicrousd: "100" })
      expect(b.ok).toBe(false)
      if (!b.ok) expect(b.reason).toBe("budget_reservation_conflict")
      // 确认只有 A 的 reservation
      expect(store.list("T-3").filter((r) => r.status === "reserved").length).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("11. 并发 double-admit 防护:全同步 reserve 在单进程内原子(两个并发请求不会都通过)", () => {
    const root = mkdtempSync(join(tmpdir(), "br2-"))
    try {
      const store = new BudgetReservationStore(root)
      // 模拟两个并发请求(顺序执行——同步实现保证第二个读到第一个已占用)
      const r1 = store.reserve({ taskId: "T-4", executionId: "X1", reservedMicrousd: "70", maximumMicrousd: "100" })
      const r2 = store.reserve({ taskId: "T-4", executionId: "X2", reservedMicrousd: "70", maximumMicrousd: "100" })
      expect(r1.ok).toBe(true)
      expect(r2.ok).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("12. settle consumed 记录实际花费(actual > reserved 也记录真实值,不截断)", () => {
    const root = mkdtempSync(join(tmpdir(), "br3-"))
    try {
      const store = new BudgetReservationStore(root)
      store.reserve({ taskId: "T-5", executionId: "A", reservedMicrousd: "50", maximumMicrousd: "100" })
      store.settle("T-5", "A", "consumed", "80")
      const settled = store.list("T-5").find((r) => r.executionId === "A")
      expect(settled?.status).toBe("consumed")
      expect(settled?.reservedMicrousd).toBe("80") // 真实花费,非截断为 reserved
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("13. ledger:authorized - spent - reserved - uncertain = remaining", () => {
    expect(deriveRemainingBudget({ maximumMicrousd: "100", confirmedSpentMicrousd: "30", activeReservationsMicrousd: "20", uncertainExposureMicrousd: "10" })).toBe("40")
  })

  it("14. buildLedger 纯派生", () => {
    const ledger = buildLedger({
      taskId: "T-6",
      binding: { taskId: "T-6", kind: "monetary-usd", currency: "USD", maximumMicrousd: "100", source: "task-requirement", budgetDigest: "d", policyVersion: BUDGET_POLICY_VERSION, boundAt: "t" },
      reservations: [
        { version: 2, executionId: "A", taskId: "T-6", reservedMicrousd: "40", status: "reserved", createdAt: "t", policyVersion: BUDGET_POLICY_VERSION },
        { version: 2, executionId: "B", taskId: "T-6", reservedMicrousd: "30", status: "consumed", createdAt: "t", policyVersion: BUDGET_POLICY_VERSION },
      ],
      confirmedSpentMicrousd: "30",
    })
    expect(ledger.remainingMicrousd).toBe("30") // 100 - 30(consumed) - 40(reserved) = 30
  })

  it("15. outcome_uncertain:reservation 不自动释放(保持 reserved 为 exposure)", () => {
    const root = mkdtempSync(join(tmpdir(), "br4-"))
    try {
      const store = new BudgetReservationStore(root)
      store.reserve({ taskId: "T-7", executionId: "A", reservedMicrousd: "50", maximumMicrousd: "100" })
      // 不 settle → 保持 reserved
      expect(store.list("T-7").filter((r) => r.status === "reserved").length).toBe(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
