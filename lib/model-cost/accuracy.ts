/**
 * Model Cost Evidence Accuracy（DCOS-MODEL-COST-EVIDENCE-ACCURACY-1）。
 *
 * expectedCost ≠ reservationAmount:
 *  Prediction may be optimized. Authority may not be weakened by optimistic prediction.
 *  Cost accuracy may improve routing. It may never silently weaken budget authority.
 *
 * 金额一律 integer micros(禁止 binary float 表示预算权威金额)。
 * Estimate immutable after invocation authority is granted(不能回填)。
 * Under-reservation is a safety event, not merely an accuracy statistic.
 */
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs"
import { join } from "node:path"

export const COST_ACCURACY_POLICY_VERSION = "model-cost-accuracy-v1"

/** Actual cost 证据等级:provider_billed_request 最强;reconstructed 必须如实标注;unavailable 不得填 0。 */
export type ActualCostSource =
  | "provider_billed_request"
  | "provider_usage_plus_price_schedule"
  | "provider_invoice_attribution"
  | "unavailable"

export type CostAccuracyRecord = {
  version: 1
  operationId: string
  executionId: string
  providerId: string
  modelId: string
  runtimeId: string
  currency: "USD"
  estimate: {
    expectedCostMicros: number
    reservationAmountMicros: number
    estimatedAt: string
    /** immutable:invocation authority 授予后不可改写。 */
    immutable: true
  }
  observed?: {
    actualCostMicros?: number
    actualCostSource: ActualCostSource
    providerEvidenceRef?: string
    observedAt: string
  }
  metrics?: {
    signedError?: number
    absoluteError?: number
    relativeError?: number
    reservationCoverage?: boolean
    /** actual > reservation → safety event(不得当普通 settlement)。 */
    underReservation: boolean
  }
  pricingRef?: string
  pricingDigest?: string
  reconciledAt?: string
  evidenceDigest: string
  policyVersion: string
}

export function costAccuracyDigest(input: {
  operationId: string
  executionId: string
  providerId: string
  modelId: string
  runtimeId: string
  expectedCostMicros?: number
  reservationAmountMicros: number
  actualCostMicros?: number
  actualCostSource: ActualCostSource
  pricingDigest?: string
  estimatedAt?: string
  observedAt?: string
}): string {
  return createHash("sha256")
    .update(
      [
        input.operationId,
        input.executionId,
        input.providerId,
        input.modelId,
        input.runtimeId,
        String(input.expectedCostMicros ?? ""),
        String(input.reservationAmountMicros),
        String(input.actualCostMicros ?? ""),
        input.actualCostSource,
        input.pricingDigest ?? "",
        input.estimatedAt ?? "",
        input.observedAt ?? "",
      ].join("|"),
    )
    .digest("hex")
}

export type CostAccuracySummary = {
  sampleCount: number
  meanAbsoluteError: number
  medianAbsoluteError: number
  maxUnderestimation: number
  underestimationRate: number
  reservationCoverageRate: number
  underReservationCount: number
  overestimateCount: number
}

export class CostAccuracyStore {
  constructor(private readonly root: string) {}

  private file(operationId: string): string {
    const safe = operationId.replace(/[^a-zA-Z0-9_.-]/g, "")
    return join(this.root, `${safe}.json`)
  }

  list(): CostAccuracyRecord[] {
    const records: CostAccuracyRecord[] = []
    try {
      for (const f of readdirSync(this.root)) {
        if (!f.endsWith(".json")) continue
        try {
          records.push(JSON.parse(readFileSync(join(this.root, f), "utf8")) as CostAccuracyRecord)
        } catch {
          /* skip corrupt */
        }
      }
    } catch {
      /* empty */
    }
    return records
  }

  /** 记录 invocation 前 estimate(immutable:同 operation 已有 estimate → 拒绝覆盖)。 */
  recordEstimate(input: {
    operationId: string
    executionId: string
    providerId: string
    modelId: string
    runtimeId: string
    expectedCostMicros: number
    reservationAmountMicros: number
    pricingRef?: string
    pricingDigest?: string
  }): { ok: true; record: CostAccuracyRecord } | { ok: false; reason: string } {
    mkdirSync(this.root, { recursive: true })
    const existing = this.load(input.operationId)
    if (existing) {
      if (existing.observed) return { ok: true, record: existing } // 已 reconciliation,幂等返回
      return { ok: false, reason: "cost_estimate_immutable_conflict" } // estimate 已存在不可覆盖
    }
    const estimatedAt = new Date().toISOString()
    const record: CostAccuracyRecord = {
      version: 1,
      operationId: input.operationId,
      executionId: input.executionId,
      providerId: input.providerId,
      modelId: input.modelId,
      runtimeId: input.runtimeId,
      currency: "USD",
      estimate: {
        expectedCostMicros: input.expectedCostMicros,
        reservationAmountMicros: input.reservationAmountMicros,
        estimatedAt,
        immutable: true,
      },
      pricingRef: input.pricingRef,
      pricingDigest: input.pricingDigest,
      evidenceDigest: costAccuracyDigest({
        operationId: input.operationId,
        executionId: input.executionId,
        providerId: input.providerId,
        modelId: input.modelId,
        runtimeId: input.runtimeId,
        expectedCostMicros: input.expectedCostMicros,
        reservationAmountMicros: input.reservationAmountMicros,
        actualCostSource: "unavailable",
        pricingDigest: input.pricingDigest,
        estimatedAt,
      }),
      policyVersion: COST_ACCURACY_POLICY_VERSION,
    }
    this.write(input.operationId, record)
    return { ok: true, record }
  }

  /**
   * 记录 invocation 后 observation:绑定 actual + source + metrics。
   * actual > reservation → underReservation safety event(显式标记,不隐藏)。
   */
  recordObservation(input: {
    operationId: string
    executionId: string
    providerId: string
    modelId: string
    runtimeId: string
    actualCostMicros?: number
    actualCostSource: ActualCostSource
    providerEvidenceRef?: string
  }): { ok: true; record: CostAccuracyRecord } | { ok: false; reason: string } {
    const existing = this.load(input.operationId)
    if (!existing) {
      return { ok: false, reason: "cost_estimate_missing" } // 没有 estimate 不能 observation(不变量)
    }
    if (existing.observed) {
      // idempotent replay:同 actual → 返回 existing;不同 actual → fail closed
      if (existing.observed.actualCostMicros === input.actualCostMicros) {
        return { ok: true, record: existing }
      }
      return { ok: false, reason: "cost_observation_conflict" }
    }
    const actual = input.actualCostMicros
    const expected = existing.estimate.expectedCostMicros
    const reserved = existing.estimate.reservationAmountMicros
    const observedAt = new Date().toISOString()
    const signedError = actual !== undefined ? expected - actual : undefined
    const absoluteError = actual !== undefined ? Math.abs(expected - actual) : undefined
    const relativeError = actual !== undefined && actual > 0 ? Math.abs(expected - actual) / actual : undefined
    const reservationCoverage = actual !== undefined ? actual <= reserved : undefined
    const underReservation = actual !== undefined && actual > reserved
    const record: CostAccuracyRecord = {
      ...existing,
      observed: {
        actualCostMicros: actual, // unavailable 不填 0:undefined 表示 unknown
        actualCostSource: input.actualCostSource,
        providerEvidenceRef: input.providerEvidenceRef,
        observedAt,
      },
      metrics: {
        signedError,
        absoluteError,
        relativeError,
        reservationCoverage,
        underReservation,
      },
      reconciledAt: observedAt,
      evidenceDigest: costAccuracyDigest({
        operationId: existing.operationId,
        executionId: existing.executionId,
        providerId: existing.providerId,
        modelId: existing.modelId,
        runtimeId: existing.runtimeId,
        expectedCostMicros: expected,
        reservationAmountMicros: reserved,
        actualCostMicros: actual,
        actualCostSource: input.actualCostSource,
        pricingDigest: existing.pricingDigest,
        estimatedAt: existing.estimate.estimatedAt,
        observedAt,
      }),
    }
    this.write(input.operationId, record)
    return { ok: true, record }
  }

  load(operationId: string): CostAccuracyRecord | null {
    try {
      return JSON.parse(readFileSync(this.file(operationId), "utf8")) as CostAccuracyRecord
    } catch {
      return null
    }
  }

  private write(operationId: string, record: CostAccuracyRecord): void {
    const file = this.file(operationId)
    writeFileSync(file + ".tmp", JSON.stringify(record, null, 2), "utf8")
    renameSync(file + ".tmp", file)
  }

  verifyIntegrity(record: CostAccuracyRecord): boolean {
    try {
      const recomputed = costAccuracyDigest({
        operationId: record.operationId,
        executionId: record.executionId,
        providerId: record.providerId,
        modelId: record.modelId,
        runtimeId: record.runtimeId,
        expectedCostMicros: record.estimate.expectedCostMicros,
        reservationAmountMicros: record.estimate.reservationAmountMicros,
        actualCostMicros: record.observed?.actualCostMicros,
        actualCostSource: record.observed?.actualCostSource ?? "unavailable",
        pricingDigest: record.pricingDigest,
        estimatedAt: record.estimate.estimatedAt,
        observedAt: record.observed?.observedAt,
      })
      return recomputed === record.evidenceDigest
    } catch {
      return false
    }
  }

  /** 聚合 accuracy summary(诚实测量,非装饰指标)。 */
  summary(): CostAccuracySummary {
    const records = this.list().filter((r) => r.observed && r.metrics)
    if (records.length === 0) {
      return {
        sampleCount: 0,
        meanAbsoluteError: 0,
        medianAbsoluteError: 0,
        maxUnderestimation: 0,
        underestimationRate: 0,
        reservationCoverageRate: 0,
        underReservationCount: 0,
        overestimateCount: 0,
      }
    }
    const absErrors = records.map((r) => r.metrics!.absoluteError ?? 0)
    const sorted = absErrors.slice().sort((a, b) => a - b)
    const median = sorted[Math.floor(sorted.length / 2)]
    const mean = absErrors.reduce((s, x) => s + x, 0) / absErrors.length
    const underestimations = records.filter((r) => (r.metrics!.signedError ?? 0) < 0)
    const maxUnder = underestimations.reduce((m, r) => Math.max(m, -(r.metrics!.signedError ?? 0)), 0)
    const underRes = records.filter((r) => r.metrics!.underReservation).length
    const over = records.filter((r) => (r.metrics!.signedError ?? 0) > 0).length
    const covered = records.filter((r) => r.metrics!.reservationCoverage).length
    return {
      sampleCount: records.length,
      meanAbsoluteError: Math.round(mean),
      medianAbsoluteError: median,
      maxUnderestimation: Math.round(maxUnder),
      underestimationRate: underestimations.length / records.length,
      reservationCoverageRate: covered / records.length,
      underReservationCount: underRes,
      overestimateCount: over,
    }
  }
}
