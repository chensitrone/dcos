/**
 * Runtime Reliability evidence（DCOS-RUNTIME-HEALTH-RELIABILITY-1）。
 *
 * Reliability 只来自 DCOS-owned execution truth(results/*.json + dispatch records)。
 * Runtime self-report 不是 source。
 * 原则:
 *  - success/review_pending 不是 Runtime failure。
 *  - integrity failure(provider/compute/environment binding conflict)不污染 Runtime reliability。
 *  - outcome_uncertain 单独计数(不直接算 failure)。
 *  - 样本不足 → neutral baseline(不惩罚新 Runtime,不吹捧 1/1=100%)。
 */
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"

export const RUNTIME_RELIABILITY_POLICY_VERSION = "runtime-reliability-policy-v1"
export const RELIABILITY_WINDOW_SIZE = 20
export const RELIABILITY_MIN_SAMPLES = 5

/** Control-plane integrity failures:DCOS 自己的治理/集成问题,不能归罪给 Runtime。 */
export const INTEGRITY_FAILURE_CLASSES = new Set([
  "provider_binding_conflict",
  "compute_profile_binding_conflict",
  "compute_enforcement_conflict",
  "environment_enforcement_conflict",
  "environment_binding_conflict",
  "evidence_scope_conflict",
])

export type ExecutionOutcomeRecord = {
  executionId: string
  dispatchId?: string
  runtimeId?: string
  outcome: string
  failureClass?: string | null
  observedAt?: string
}

export type RuntimeReliabilitySnapshot = {
  runtimeId: string
  windowSize: number
  sampleCount: number
  succeeded: number
  failed: number
  uncertain: number
  excludedIntegrityFailures: number
  consecutiveFailures: number
  successRate?: number
  insufficientSample: boolean
  calculatedAt: string
  policyVersion: string
}

/** 纯派生:从 outcome records 计算 snapshot(不修改历史)。 */
export function deriveReliabilitySnapshot(input: {
  runtimeId: string
  records: ExecutionOutcomeRecord[]
  windowSize?: number
  minSamples?: number
  now?: () => Date
}): RuntimeReliabilitySnapshot {
  const windowSize = input.windowSize ?? RELIABILITY_WINDOW_SIZE
  const minSamples = input.minSamples ?? RELIABILITY_MIN_SAMPLES

  // 只取该 runtime 的记录,按 observedAt 降序取最近 N 条
  const own = input.records
    .filter((r) => r.runtimeId === input.runtimeId)
    .sort((a, b) => (a.observedAt ?? "").localeCompare(b.observedAt ?? ""))
    .slice(-windowSize)

  let succeeded = 0
  let failed = 0
  let uncertain = 0
  let excludedIntegrityFailures = 0
  let consecutiveFailures = 0

  for (const record of own) {
    if (record.outcome === "succeeded") {
      succeeded++
      consecutiveFailures = 0
      continue
    }
    if (record.outcome === "uncertain" || record.outcome === "outcome_uncertain") {
      uncertain++
      continue
    }
    // failed / 其他
    if (record.failureClass && INTEGRITY_FAILURE_CLASSES.has(record.failureClass)) {
      excludedIntegrityFailures++
      continue // 不污染 Runtime reliability
    }
    failed++
    consecutiveFailures++
  }

  const sampleCount = succeeded + failed
  const successRate = sampleCount >= minSamples && sampleCount > 0 ? succeeded / sampleCount : undefined

  return {
    runtimeId: input.runtimeId,
    windowSize,
    sampleCount,
    succeeded,
    failed,
    uncertain,
    excludedIntegrityFailures,
    consecutiveFailures,
    successRate,
    insufficientSample: sampleCount < minSamples,
    calculatedAt: (input.now ?? (() => new Date()))().toISOString(),
    policyVersion: RUNTIME_RELIABILITY_POLICY_VERSION,
  }
}

/** 从 dispatch store 目录派生(join results + records 拿 runtimeId)。 */
export function deriveReliabilitySnapshots(input: {
  resultsRoot: string
  recordsRoot: string
  runtimeIds: string[]
  now?: () => Date
}): Record<string, RuntimeReliabilitySnapshot> {
  const recordsByExecution = new Map<string, { runtimeId?: string; observedAt?: string }>()
  try {
    for (const file of readdirSync(input.recordsRoot)) {
      if (!file.endsWith(".json")) continue
      try {
        const d = JSON.parse(readFileSync(join(input.recordsRoot, file), "utf8")) as {
          executionId?: string
          runtimeId?: string
        }
        if (d.executionId) recordsByExecution.set(d.executionId, { runtimeId: d.runtimeId })
      } catch {
        /* corrupt record → skip(不 crash) */
      }
    }
  } catch {
    /* 目录缺失 → 空 */
  }

  const outcomes: ExecutionOutcomeRecord[] = []
  try {
    for (const file of readdirSync(input.resultsRoot)) {
      if (!file.endsWith(".json")) continue
      try {
        const d = JSON.parse(readFileSync(join(input.resultsRoot, file), "utf8")) as ExecutionOutcomeRecord & {
          executionId?: string
        }
        const meta = d.executionId ? recordsByExecution.get(d.executionId) : undefined
        outcomes.push({
          executionId: d.executionId ?? file,
          runtimeId: d.runtimeId ?? meta?.runtimeId ?? "unknown",
          outcome: d.outcome,
          failureClass: d.failureClass ?? null,
          observedAt: d.observedAt ?? meta?.observedAt,
        })
      } catch {
        /* skip */
      }
    }
  } catch {
    /* skip */
  }

  const result: Record<string, RuntimeReliabilitySnapshot> = {}
  for (const runtimeId of input.runtimeIds) {
    result[runtimeId] = deriveReliabilitySnapshot({ runtimeId, records: outcomes, now: input.now })
  }
  return result
}

/**
 * Reliability soft score(basis points 整数,可审计)。
 * neutral baseline(insufficient/zero sample)= 0。
 * 加分:successRate(已足够样本)。
 * 惩罚:consecutiveFailures 每条 -50;uncertain 每条 -20。
 */
export function reliabilityScore(snapshot: RuntimeReliabilitySnapshot): number {
  if (snapshot.insufficientSample || snapshot.successRate === undefined) return 0
  let score = Math.round(snapshot.successRate * 1000)
  score -= snapshot.consecutiveFailures * 50
  score -= snapshot.uncertain * 20
  return Math.max(0, score)
}
