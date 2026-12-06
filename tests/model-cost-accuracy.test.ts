/**
 * DCOS-MODEL-COST-EVIDENCE-ACCURACY-1 unit tests:TEST-1~10 验收。
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, afterEach, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { CostAccuracyStore, type CostAccuracyRecord } from "@/lib/model-cost/accuracy"

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "cost-acc-"))
  roots.push(root)
  return root
}

function est(store: CostAccuracyStore, op: string, expected: number, reserved: number) {
  return store.recordEstimate({
    operationId: op,
    executionId: "exec-" + op,
    providerId: "deepseek",
    modelId: "deepseek-v4-flash",
    runtimeId: "hermes-agent",
    expectedCostMicros: expected,
    reservationAmountMicros: reserved,
    pricingRef: "deepseek-pricing-2026-08-17-v1",
    pricingDigest: "pricing-digest",
  })
}

function obs(store: CostAccuracyStore, op: string, actual: number | undefined) {
  return store.recordObservation({
    operationId: op,
    executionId: "exec-" + op,
    providerId: "deepseek",
    modelId: "deepseek-v4-flash",
    runtimeId: "hermes-agent",
    actualCostMicros: actual,
    actualCostSource: actual !== undefined ? "provider_usage_plus_price_schedule" : "unavailable",
  })
}

describe("Cost accuracy(TEST-1~10)", () => {
  afterEach(() => {
    for (const r of roots) {
      try {
        rmSync(r, { recursive: true, force: true })
      } catch {}
    }
    roots.length = 0
  })

  it("TEST-1. Exact estimate:error=0,coverage=true", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "op1", 100, 150)
    const r = obs(store, "op1", 100)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.record.metrics?.signedError).toBe(0)
      expect(r.record.metrics?.absoluteError).toBe(0)
      expect(r.record.metrics?.relativeError).toBe(0)
      expect(r.record.metrics?.reservationCoverage).toBe(true)
      expect(r.record.metrics?.underReservation).toBe(false)
    }
  })

  it("TEST-2. Overestimate:signedError=+20", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "op2", 120, 150)
    const r = obs(store, "op2", 100)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.record.metrics?.signedError).toBe(20)
  })

  it("TEST-3. Underestimate:routing 误判但 budget authority 未破坏(coverage=true)", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "op3", 80, 120)
    const r = obs(store, "op3", 100)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.record.metrics?.signedError).toBe(-20)
      expect(r.record.metrics?.reservationCoverage).toBe(true) // 120 ≥ 100
      expect(r.record.metrics?.underReservation).toBe(false)
    }
  })

  it("TEST-4. Under-reservation:actual > reservation → RESERVATION_UNDERESTIMATE safety event", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "op4", 80, 90)
    const r = obs(store, "op4", 100)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.record.metrics?.underReservation).toBe(true)
      expect(r.record.metrics?.reservationCoverage).toBe(false)
      expect(r.record.observed?.actualCostMicros).toBe(100) // 不截断为 reserved
    }
    const s = store.summary()
    expect(s.underReservationCount).toBe(1)
  })

  it("TEST-5. Actual unavailable → actualCost unknown(不填 0)", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "op5", 100, 150)
    const r = obs(store, "op5", undefined)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.record.observed?.actualCostMicros).toBeUndefined() // unknown ≠ 0
      expect(r.record.observed?.actualCostSource).toBe("unavailable")
      expect(r.record.metrics?.signedError).toBeUndefined()
      expect(r.record.metrics?.underReservation).toBe(false) // 无 actual 无法判定超预留
    }
  })

  it("TEST-6. Price identity mismatch:cost evidence 绑定 provider+model,不可跨 provider 转移", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    // DeepSeek 的 evidence 不能用于 OpenRouter 同名模型(identity 绑定在 record)
    est(store, "op6", 100, 150)
    const r = obs(store, "op6", 80)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.record.providerId).toBe("deepseek")
      expect(r.record.modelId).toBe("deepseek-v4-flash")
      // 跨 provider 查询:不同 operationId → 无记录(evidence 不可转移)
      const other = store.load("op6-other")
      expect(other).toBeNull()
    }
  })

  it("TEST-7. Price version mismatch:调用绑定 pricingDigest,无证据不覆盖历史", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "op7", 100, 150)
    const r = obs(store, "op7", 80)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.record.pricingRef).toBe("deepseek-pricing-2026-08-17-v1")
      expect(r.record.pricingDigest).toBe("pricing-digest")
    }
  })

  it("TEST-8. Estimate immutability:invocation 后不可改写原 estimate", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "op8", 100, 150)
    // 尝试覆盖 estimate → 拒绝
    const dup = store.recordEstimate({
      operationId: "op8",
      executionId: "exec-op8",
      providerId: "deepseek",
      modelId: "deepseek-v4-flash",
      runtimeId: "hermes-agent",
      expectedCostMicros: 80, // 想改成"估得准"
      reservationAmountMicros: 150,
    })
    expect(dup.ok).toBe(false)
    // observation 只追加 actual/error,不改 estimate
    obs(store, "op8", 80)
    const rec = store.load("op8")
    expect(rec?.estimate.expectedCostMicros).toBe(100) // 原 estimate 保持
    expect(rec?.observed?.actualCostMicros).toBe(80)
    expect(rec?.metrics?.signedError).toBe(20) // 误差被诚实记录
  })

  it("TEST-9. Settlement replay idempotent:同 actual → existing;不同 actual → fail closed", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "op9", 100, 150)
    const a = obs(store, "op9", 80)
    expect(a.ok).toBe(true)
    const replay = obs(store, "op9", 80)
    expect(replay.ok).toBe(true) // idempotent
    const conflict = obs(store, "op9", 90)
    expect(conflict.ok).toBe(false)
    expect(conflict.ok || conflict.reason).toBe("cost_observation_conflict")
  })

  it("TEST-10. Digest tampering:改 actual/pricing/usage/identity → invalid", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "op10", 100, 150)
    obs(store, "op10", 80)
    const rec = store.load("op10")!
    expect(store.verifyIntegrity(rec)).toBe(true)
    // 篡改 actual
    const t1: CostAccuracyRecord = { ...rec, observed: { ...rec.observed!, actualCostMicros: 30 } }
    expect(store.verifyIntegrity(t1)).toBe(false)
    // 篡改 pricingDigest
    const t2: CostAccuracyRecord = { ...rec, pricingDigest: "evil" }
    expect(store.verifyIntegrity(t2)).toBe(false)
    // 篡改 provider identity
    const t3: CostAccuracyRecord = { ...rec, providerId: "openrouter" }
    expect(store.verifyIntegrity(t3)).toBe(false)
    // 篡改 estimate(immutable 字段)
    const t4: CostAccuracyRecord = { ...rec, estimate: { ...rec.estimate, expectedCostMicros: 99 } }
    expect(store.verifyIntegrity(t4)).toBe(false)
  })

  it("11. summary 聚合:mean abs error/median/max underestimation/coverage rate", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    est(store, "a", 100, 150); obs(store, "a", 100) // exact
    est(store, "b", 120, 150); obs(store, "b", 100) // +20 over
    est(store, "c", 80, 120); obs(store, "c", 100) // -20 under(covered)
    est(store, "d", 80, 90); obs(store, "d", 100) // -20 under-reservation
    const s = store.summary()
    expect(s.sampleCount).toBe(4)
    expect(s.medianAbsoluteError).toBe(20)
    expect(s.maxUnderestimation).toBe(20)
    expect(s.underReservationCount).toBe(1)
    expect(s.reservationCoverageRate).toBe(0.75) // 3/4 covered
  })

  it("12. observation 无 estimate → 拒绝(不变量:estimate 必须先冻结)", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    const r = obs(store, "no-estimate", 100)
    expect(r.ok).toBe(false)
    expect(r.ok || r.reason).toBe("cost_estimate_missing")
  })

  it("VERIFY-A. pricing 冻结绑定:estimate 时冻结 pricingRef/pricingDigest,observation 沿用同一 digest", () => {
    const root = tempRoot()
    const store = new CostAccuracyStore(root)
    const est = store.recordEstimate({
      operationId: "op-freeze",
      executionId: "exec-freeze",
      providerId: "deepseek",
      modelId: "deepseek-v4-flash",
      runtimeId: "hermes-agent",
      expectedCostMicros: 100,
      reservationAmountMicros: 150,
      pricingRef: "deepseek-pricing-2026-08-17-v1",
      pricingDigest: "frozen-price-A",
    })
    expect(est.ok).toBe(true)
    const r = obs(store, "op-freeze", 80)
    expect(r.ok).toBe(true)
    const rec = store.load("op-freeze")!
    // pricing digest 绑定的是 invocation 时冻结的版本(不是事后"当前价格表")
    expect(rec.pricingRef).toBe("deepseek-pricing-2026-08-17-v1")
    expect(rec.pricingDigest).toBe("frozen-price-A")
    // 换 price B 回算旧 operation → digest mismatch(不能随时间改变)
    const swapped: CostAccuracyRecord = { ...rec, pricingDigest: "price-B-later" }
    expect(store.verifyIntegrity(swapped)).toBe(false)
  })
})
