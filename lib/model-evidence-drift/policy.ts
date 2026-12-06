/**
 * Model Evidence Drift（DCOS-MODEL-EVIDENCE-DRIFT-1）。
 *
 * Evidence Validity Lifecycle: active → suspect → stale → invalidated
 * 只回答: Evidence(t0) vs CurrentReality(t1) → same/suspect/stale/invalidated
 * 不负责: 重新 probe / 重新路由 / 自动修复。
 */
import { createHash } from "node:crypto"

export const EVIDENCE_DRIFT_POLICY_VERSION = "model-evidence-drift-v1"

export type EvidenceLifecycleState = "active" | "suspect" | "stale" | "invalidated"

export type DriftReason =
  | "PRICING_CHANGED"
  | "CONTRACT_CHANGED"
  | "IDENTITY_CHANGED"
  | "RUNTIME_CHANGED"
  | "MAX_AGE_EXCEEDED"
  | "CONTRACT_VERSION_UNKNOWN"
  | "RUNTIME_VERSION_UNKNOWN"

/** Evidence(t0) 快照:从 CapabilityEvidenceRecord / CostAccuracyRecord 提取的最小面。 */
export type EvidenceSnapshot = {
  evidenceDigest: string
  providerId: string
  modelId: string
  runtimeId: string
  capability?: string
  pricingDigest?: string
  probeContractVersion?: string
  verifiedAt: string
}

/** CurrentReality(t1):确定性来源(registry/config),非 AI 判断。 */
export type CurrentReality = {
  providerVersion?: string
  modelRegistryVersion?: string
  pricingDigest?: string
  runtimeAdapterVersion?: string
  contractVersion?: string
  /** evidence 有效窗口(ms);缺省 policy maxAge。 */
  maxAgeMs?: number
}

export type DriftDecision = {
  state: EvidenceLifecycleState
  reasons: DriftReason[]
  checkedAt: string
  policyVersion: string
}

export const DEFAULT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000 // 30 天

/**
 * 确定性 drift 评估(纯函数,无 IO):
 *  - identity 变化 → invalidated(IDENTITY_CHANGED;alias drift 禁止继承 evidence)
 *  - pricingDigest 变化 → stale(PRICING_CHANGED;cost evidence 失效)
 *  - contract 版本变化/未知 → suspect(CONTRACT_CHANGED / CONTRACT_VERSION_UNKNOWN;需重 probe)
 *  - runtime 版本变化/未知 → suspect(RUNTIME_CHANGED / RUNTIME_VERSION_UNKNOWN)
 *  - 超过 maxAge → stale(MAX_AGE_EXCEEDED;不能作为 hard evidence)
 *  全部未变且在窗口内 → active
 */
export function evaluateDrift(input: { snapshot: EvidenceSnapshot; reality: CurrentReality; now?: number }): DriftDecision {
  const now = input.now ?? Date.now()
  const reasons: DriftReason[] = []

  // DRIFT-003:model identity(alias drift 禁止继承)
  if (input.reality.modelRegistryVersion !== undefined && input.snapshot.modelId !== input.reality.modelRegistryVersion) {
    reasons.push("IDENTITY_CHANGED")
    return { state: "invalidated", reasons, checkedAt: new Date(now).toISOString(), policyVersion: EVIDENCE_DRIFT_POLICY_VERSION }
  }

  // DRIFT-001:pricing change → stale(cost evidence 失效)
  if (input.reality.pricingDigest !== undefined && input.snapshot.pricingDigest !== undefined && input.snapshot.pricingDigest !== input.reality.pricingDigest) {
    reasons.push("PRICING_CHANGED")
    return { state: "stale", reasons, checkedAt: new Date(now).toISOString(), policyVersion: EVIDENCE_DRIFT_POLICY_VERSION }
  }

  // DRIFT-002:contract 版本变化 → suspect(需重 probe);未知 → suspect(保守)
  if (input.reality.contractVersion !== undefined) {
    if (input.snapshot.probeContractVersion !== undefined) {
      if (input.snapshot.probeContractVersion !== input.reality.contractVersion) {
        reasons.push("CONTRACT_CHANGED")
        return { state: "suspect", reasons, checkedAt: new Date(now).toISOString(), policyVersion: EVIDENCE_DRIFT_POLICY_VERSION }
      }
    } else if (input.snapshot.capability !== undefined) {
      // 旧 capability record 无 contractVersion 字段 → 无法证明 contract 未变 → suspect(保守)
      reasons.push("CONTRACT_VERSION_UNKNOWN")
      return { state: "suspect", reasons, checkedAt: new Date(now).toISOString(), policyVersion: EVIDENCE_DRIFT_POLICY_VERSION }
    }
  }

  // DRIFT-004:runtime adapter 版本变化/未知 → suspect
  if (input.reality.runtimeAdapterVersion !== undefined && input.snapshot.runtimeId !== input.reality.runtimeAdapterVersion) {
    reasons.push("RUNTIME_CHANGED")
    return { state: "suspect", reasons, checkedAt: new Date(now).toISOString(), policyVersion: EVIDENCE_DRIFT_POLICY_VERSION }
  }

  // 超过有效窗口 → stale
  const maxAge = input.reality.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  const verifiedAt = new Date(input.snapshot.verifiedAt).getTime()
  if (Number.isFinite(verifiedAt) && now - verifiedAt > maxAge) {
    reasons.push("MAX_AGE_EXCEEDED")
    return { state: "stale", reasons, checkedAt: new Date(now).toISOString(), policyVersion: EVIDENCE_DRIFT_POLICY_VERSION }
  }

  return { state: "active", reasons: [], checkedAt: new Date(now).toISOString(), policyVersion: EVIDENCE_DRIFT_POLICY_VERSION }
}

/** Drift event digest(append-only 历史不可变,事件可追溯)。 */
export function driftEventDigest(input: { evidenceDigest: string; state: string; reasons: string[]; checkedAt: string }): string {
  return createHash("sha256")
    .update([input.evidenceDigest, input.state, input.reasons.join(","), input.checkedAt].join("|"))
    .digest("hex")
}
