/**
 * Drift evaluation wiring（DCOS-MODEL-EVIDENCE-DRIFT-1）。
 * 从现有 CapabilityEvidenceRecord / CostAccuracyRecord 提取 EvidenceSnapshot,
 * 构造 CurrentReality(确定性来源),评估并 append-only 记录。
 * Evidence history immutable;不 rewrite 任何历史。
 */
import type { CapabilityEvidenceRecord } from "@/lib/model-capability/types"
import type { CostAccuracyRecord } from "@/lib/model-cost/accuracy"
import { CAPABILITY_PROBE_CONTRACT_VERSION } from "@/lib/model-capability/probes"
import { DEFAULT_MAX_AGE_MS, evaluateDrift, type CurrentReality, type DriftDecision, type EvidenceSnapshot } from "./policy"
import { DriftEventStore } from "./store"

/** Capability evidence → snapshot(旧记录无 probeContractVersion 字段 → undefined,评估时保守 suspect)。 */
export function snapshotFromCapabilityRecord(record: CapabilityEvidenceRecord): EvidenceSnapshot {
  return {
    evidenceDigest: record.evidenceDigest,
    providerId: record.providerId,
    modelId: record.modelId,
    runtimeId: record.runtimeId,
    capability: record.capability,
    pricingDigest: undefined,
    probeContractVersion: undefined, // v1 record 无显式字段(在 outcomeDigest 内);保守处理见 policy
    verifiedAt: record.verifiedAt ?? record.evidenceDigest, // verifiedAt 缺失 → 无法计算 maxAge → 用 digest 占位(评估将 stale 因非有限时间)
  }
}

/** Cost evidence → snapshot(带 pricingDigest → DRIFT-001 可纯检测)。 */
export function snapshotFromCostRecord(record: CostAccuracyRecord): EvidenceSnapshot {
  return {
    evidenceDigest: record.evidenceDigest,
    providerId: record.providerId,
    modelId: record.modelId,
    runtimeId: record.runtimeId,
    capability: undefined,
    pricingDigest: record.pricingDigest,
    probeContractVersion: undefined,
    verifiedAt: record.estimate.estimatedAt,
  }
}

/** 构造 CurrentReality(确定性来源):model registry 当前 id、当前 pricing digest、当前 contract 版本。 */
export function buildReality(input: {
  modelRegistryVersion?: string
  currentPricingDigest?: string
  runtimeAdapterVersion?: string
  contractVersion?: string
  maxAgeMs?: number
}): CurrentReality {
  return {
    modelRegistryVersion: input.modelRegistryVersion,
    pricingDigest: input.currentPricingDigest,
    runtimeAdapterVersion: input.runtimeAdapterVersion,
    contractVersion: input.contractVersion ?? CAPABILITY_PROBE_CONTRACT_VERSION,
    maxAgeMs: input.maxAgeMs ?? DEFAULT_MAX_AGE_MS,
  }
}

/** 评估 + append-only 持久化(restart 后可恢复最新状态)。 */
export function evaluateAndRecord(input: {
  store: DriftEventStore
  snapshot: EvidenceSnapshot
  reality: CurrentReality
  now?: number
}): { decision: DriftDecision; recorded: boolean } {
  const decision = evaluateDrift({ snapshot: input.snapshot, reality: input.reality, now: input.now })
  // append-only:同 evidence 每次评估追加事件(历史不可变)
  input.store.append(decision, input.snapshot.evidenceDigest)
  return { decision, recorded: true }
}

/** 状态严重度排序(invalidated 最严)。 */
const STATE_SEVERITY: Record<DriftDecision["state"], number> = { active: 0, suspect: 1, stale: 2, invalidated: 3 }

/**
 * Governed mode drift 评估:对 model 的 capability + cost evidence 记录逐条评估,
 * 取最严格状态。无任何 evidence 记录 → undefined(该 model 不受 evidence gate,不适用 drift)。
 * 有 evidence 记录则**必经** drift 评估(不存在"有 evidence 但无 drift result")。
 */
export function driftStateForModel(input: {
  driftStore: DriftEventStore
  capabilityRecords: CapabilityEvidenceRecord[]
  costRecords: CostAccuracyRecord[]
  modelId: string
  providerId: string
  runtimeId: string
  reality: CurrentReality
  now?: number
}): DriftDecision["state"] | undefined {
  const snapshots: EvidenceSnapshot[] = [
    ...input.capabilityRecords
      .filter((r) => r.providerId === input.providerId && r.modelId === input.modelId && r.runtimeId === input.runtimeId)
      .map(snapshotFromCapabilityRecord),
    ...input.costRecords
      .filter((r) => r.providerId === input.providerId && r.modelId === input.modelId && r.runtimeId === input.runtimeId)
      .map(snapshotFromCostRecord),
  ]
  if (snapshots.length === 0) return undefined // 无 evidence → 不适用(非 evidence-backed model)
  let worst: DriftDecision["state"] = "active"
  for (const snap of snapshots) {
    const { decision } = evaluateAndRecord({ store: input.driftStore, snapshot: snap, reality: input.reality, now: input.now })
    if (STATE_SEVERITY[decision.state] > STATE_SEVERITY[worst]) worst = decision.state
  }
  return worst
}
