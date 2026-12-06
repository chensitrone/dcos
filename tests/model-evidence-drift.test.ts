/**
 * DCOS-MODEL-EVIDENCE-DRIFT-1 tests:TEST-1~8 验收。
 */
import { mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, afterEach, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { evaluateDrift, EVIDENCE_DRIFT_POLICY_VERSION, type DriftDecision, type EvidenceSnapshot } from "@/lib/model-evidence-drift/policy"
import { DriftEventStore } from "@/lib/model-evidence-drift/store"
import { snapshotFromCostRecord, buildReality, evaluateAndRecord, driftStateForModel } from "@/lib/model-evidence-drift/evaluate"
import { selectBudgetAwareModel } from "@/lib/model-router/budget-aware"
import type { CostAccuracyRecord } from "@/lib/model-cost/accuracy"

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "drift-"))
  roots.push(root)
  return root
}

function snapshot(partial: Partial<EvidenceSnapshot> = {}): EvidenceSnapshot {
  return {
    evidenceDigest: "digest-1",
    providerId: "deepseek",
    modelId: "deepseek-v4-flash",
    runtimeId: "hermes-agent",
    capability: "structured_output",
    pricingDigest: undefined,
    probeContractVersion: "capability-probe-contract-v1",
    verifiedAt: new Date(Date.now() - 1000).toISOString(),
    ...partial,
  }
}

describe("Model evidence drift(TEST-1~8)", () => {
  afterEach(() => {
    for (const r of roots) {
      try {
        rmSync(r, { recursive: true, force: true })
      } catch {}
    }
    roots.length = 0
  })

  it("TEST-1. pricingDigest 改变 → active → stale(PRICING_CHANGED)", () => {
    const d = evaluateDrift({ snapshot: snapshot({ pricingDigest: "A" }), reality: { pricingDigest: "B" } })
    expect(d.state).toBe("stale")
    expect(d.reasons).toContain("PRICING_CHANGED")
  })

  it("TEST-2. model identity 改变 → active → invalidated(IDENTITY_CHANGED)", () => {
    const d = evaluateDrift({ snapshot: snapshot({ modelId: "deepseek-v4-flash" }), reality: { modelRegistryVersion: "deepseek-v4-flash-latest" } })
    expect(d.state).toBe("invalidated")
    expect(d.reasons).toContain("IDENTITY_CHANGED")
  })

  it("TEST-3. runtime 版本改变 → active → suspect(RUNTIME_CHANGED)", () => {
    const d = evaluateDrift({ snapshot: snapshot({ runtimeId: "hermes-agent" }), reality: { runtimeAdapterVersion: "hermes-agent-v2" } })
    expect(d.state).toBe("suspect")
    expect(d.reasons).toContain("RUNTIME_CHANGED")
  })

  it("TEST-4. contract 版本改变 → suspect(CONTRACT_CHANGED);旧记录无 contractVersion → suspect(CONTRACT_VERSION_UNKNOWN)", () => {
    const changed = evaluateDrift({ snapshot: snapshot({ probeContractVersion: "v1" }), reality: { contractVersion: "v2" } })
    expect(changed.state).toBe("suspect")
    expect(changed.reasons).toContain("CONTRACT_CHANGED")
    // 旧 record 无 probeContractVersion(capability evidence 场景)→ 保守 suspect
    const unknown = evaluateDrift({ snapshot: snapshot({ probeContractVersion: undefined, capability: "structured_output" }), reality: { contractVersion: "v1" } })
    expect(unknown.state).toBe("suspect")
    expect(unknown.reasons).toContain("CONTRACT_VERSION_UNKNOWN")
  })

  it("TEST-5. invalidated evidence:Router eligibility gate 拒绝(active 才 eligible)", () => {
    const invalidated = evaluateDrift({ snapshot: snapshot({ modelId: "old-id" }), reality: { modelRegistryVersion: "new-id" } })
    expect(invalidated.state).toBe("invalidated")
    // eligibility 映射(invalidated → deny;stale → not hard;suspect → policy;active → normal)
    const eligibility = (d: DriftDecision): "deny" | "policy" | "normal" => (d.state === "invalidated" ? "deny" : d.state === "stale" ? "policy" : d.state === "suspect" ? "policy" : "normal")
    expect(eligibility(invalidated)).toBe("deny")
    expect(eligibility(evaluateDrift({ snapshot: snapshot(), reality: {} }))).toBe("normal")
  })

  it("TEST-6. drift event append-only:历史不可修改,事件可追加", () => {
    const root = tempRoot()
    const store = new DriftEventStore(root)
    const snap = snapshot({ pricingDigest: "A" })
    const d1 = evaluateDrift({ snapshot: snap, reality: {} })
    store.append(d1, snap.evidenceDigest)
    const d2 = evaluateDrift({ snapshot: snap, reality: { pricingDigest: "B" } })
    store.append(d2, snap.evidenceDigest)
    const all = store.loadAll(snap.evidenceDigest)
    expect(all.length).toBe(2) // append-only,不覆盖
    expect(all[0].state).toBe("active")
    expect(all[1].state).toBe("stale") // 历史保留
    // 事件 digest 可验证
    for (const e of all) {
      expect(e.eventDigest.length).toBe(64)
    }
  })

  it("TEST-7. restart 恢复:latest() 返回最新 drift 状态", () => {
    const root = tempRoot()
    const store = new DriftEventStore(root)
    const snap = snapshot({ pricingDigest: "A" })
    store.append(evaluateDrift({ snapshot: snap, reality: {} }), snap.evidenceDigest)
    store.append(evaluateDrift({ snapshot: snap, reality: { pricingDigest: "B" } }), snap.evidenceDigest)
    // 模拟 restart:新 store 实例读同一 root
    const restarted = new DriftEventStore(root)
    const latest = restarted.latest(snap.evidenceDigest)
    expect(latest?.state).toBe("stale")
    expect(latest?.reasons).toContain("PRICING_CHANGED")
  })

  it("TEST-8. deterministic:同 evidence + 同 reality → 同 drift 结果", () => {
    const results = new Set<string>()
    for (let i = 0; i < 50; i++) {
      const d = evaluateDrift({ snapshot: snapshot({ pricingDigest: "A" }), reality: { pricingDigest: "B" } })
      results.add(d.state + "|" + d.reasons.join(","))
    }
    expect(results.size).toBe(1)
    expect([...results][0]).toBe("stale|PRICING_CHANGED")
  })

  it("9. maxAge:超过有效窗口 → stale(MAX_AGE_EXCEEDED);窗口内 → active", () => {
    const now = Date.now()
    const old = evaluateDrift({ snapshot: snapshot({ verifiedAt: new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString() }), reality: { maxAgeMs: 30 * 24 * 60 * 60 * 1000 }, now })
    expect(old.state).toBe("stale")
    expect(old.reasons).toContain("MAX_AGE_EXCEEDED")
    const fresh = evaluateDrift({ snapshot: snapshot({ verifiedAt: new Date(now - 1000).toISOString() }), reality: { maxAgeMs: 30 * 24 * 60 * 60 * 1000 }, now })
    expect(fresh.state).toBe("active")
  })

  it("10. cost evidence 接线:snapshotFromCostRecord 提取 pricingDigest → DRIFT-001 纯检测", () => {
    const costRecord: CostAccuracyRecord = {
      version: 1,
      operationId: "op",
      executionId: "ex",
      providerId: "openrouter",
      modelId: "hermes-openrouter-gpt4o-mini",
      runtimeId: "hermes-agent",
      currency: "USD",
      estimate: { expectedCostMicros: 100, reservationAmountMicros: 150, estimatedAt: new Date(Date.now() - 1000).toISOString(), immutable: true },
      pricingRef: "openrouter-pricing-2026-08-17-v1",
      pricingDigest: "A",
      evidenceDigest: "cost-digest",
      policyVersion: "v",
    }
    const snap = snapshotFromCostRecord(costRecord)
    const d = evaluateDrift({ snapshot: snap, reality: { pricingDigest: "B" } })
    expect(d.state).toBe("stale")
    expect(d.reasons).toContain("PRICING_CHANGED")
  })

  it("11. evaluateAndRecord:评估 + append 持久化", () => {
    const root = tempRoot()
    const store = new DriftEventStore(root)
    const snap = snapshot()
    const { decision } = evaluateAndRecord({ store, snapshot: snap, reality: buildReality({ currentPricingDigest: undefined }) })
    expect(decision.state).toBe("active")
    expect(store.latest(snap.evidenceDigest)?.state).toBe("active")
  })

  it("TEST-5b. Router 接线:invalidated/stale/suspect 不进入 sufficient set;active/无记录正常", () => {
    const mkModel = (id: string): import("@/lib/model-router/types").ModelDescriptor => ({
      descriptorVersion: 1,
      id,
      provider: "deepseek",
      model: "deepseek-v4-flash",
      supportedRuntimeIds: ["hermes-agent"],
      capabilities: ["general_reasoning" as const, "tool_reasoning" as const, "structured_output" as const],
      contextClass: "medium" as const,
      economics: { costClass: "medium" as const },
      performance: { latencyClass: "balanced" as const },
      reliability: { class: "pilot" as const },
      security: { hiddenStatePortable: false },
      availability: { enabled: true },
      origin: "real" as const,
      priority: 1,
    })
    const candidate = mkModel("m-drift")
    const stateFor: Record<string, "active" | "suspect" | "stale" | "invalidated" | undefined> = {
      "m-drift-active": "active",
      "m-drift-invalidated": "invalidated",
      "m-drift-stale": "stale",
      "m-drift-suspect": "suspect",
    }
    const withDrift = (state: "active" | "suspect" | "stale" | "invalidated") =>
      selectBudgetAwareModel({
        candidates: [mkModel("m-drift-" + state)],
        requirements: { requiredCapabilities: [] },
        runtimeId: "hermes-agent",
        driftCheck: { state: ({ modelId }) => stateFor[modelId] },
      })
    expect(withDrift("active").outcome).toBe("selected")
    expect(withDrift("invalidated").outcome).toBe("no_sufficient_model")
    expect(withDrift("stale").outcome).toBe("no_sufficient_model")
    expect(withDrift("suspect").outcome).toBe("no_sufficient_model")
    // 无 driftCheck(legacy 兼容路径)→ 正常(向后兼容)
    const legacy = selectBudgetAwareModel({ candidates: [candidate], requirements: { requiredCapabilities: [] }, runtimeId: "hermes-agent" })
    expect(legacy.outcome).toBe("selected")
  })

  it("VERIFY-2. governed mode 无 bypass:有 evidence 记录必经 drift 评估(driftStateForModel 取最严)", () => {
    const root = tempRoot()
    const driftStore = new DriftEventStore(join(root, "drift"))
    // 有 capability evidence 记录 + contract 匹配 → active(评估发生,不是无记录 normal)
    const capabilityRecord = {
      version: 1 as const,
      id: "cap-1",
      providerId: "deepseek",
      modelId: "deepseek-v4-flash",
      runtimeId: "hermes-agent",
      capability: "structured_output",
      layer: "model-native" as const,
      source: "dcos_empirical" as const,
      confidence: "verified" as const,
      probeId: "p1",
      probePassed: true,
      probeOutcomeDigest: "outcome-1",
      verifiedAt: new Date(Date.now() - 1000).toISOString(),
      evidenceDigest: "cap-digest-1",
      policyVersion: "model-capability-evidence-v1",
    }
    const state = driftStateForModel({
      driftStore,
      capabilityRecords: [capabilityRecord],
      costRecords: [],
      modelId: "deepseek-v4-flash",
      providerId: "deepseek",
      runtimeId: "hermes-agent",
      reality: buildReality({ contractVersion: "capability-probe-contract-v1" }),
    })
    // 有 evidence + 旧 record 无显式 contractVersion → 保守 suspect(评估发生,不是无记录 normal)
    expect(state).toBe("suspect")
    expect(driftStore.latest("cap-digest-1")?.state).toBe("suspect")
    expect(driftStore.latest("cap-digest-1")?.reasons).toContain("CONTRACT_VERSION_UNKNOWN")
    // 无 evidence 记录 → undefined(不适用,非 evidence-backed model——这是唯一"无 drift 结果"路径)
    const noEvidence = driftStateForModel({
      driftStore,
      capabilityRecords: [],
      costRecords: [],
      modelId: "no-evidence-model",
      providerId: "deepseek",
      runtimeId: "hermes-agent",
      reality: buildReality({}),
    })
    expect(noEvidence).toBeUndefined()
  })
})
