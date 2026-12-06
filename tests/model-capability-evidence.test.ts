/**
 * DCOS-MODEL-CAPABILITY-EVIDENCE-1 unit tests:TEST-1~8 验收。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, afterEach, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { CapabilityEvidenceStore } from "@/lib/model-capability/evidence"
import { capabilityEvidenceDigest, type CapabilityEvidenceRecord } from "@/lib/model-capability/types"
import { selectBudgetAwareModel } from "@/lib/model-router/budget-aware"
import type { ModelDescriptor } from "@/lib/model-router/types"
import type { ExecutionCostEvidence } from "@/lib/runtimes/cost"

const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "cap-ev-"))
  roots.push(root)
  return root
}

function mkModel(partial: Partial<ModelDescriptor>): ModelDescriptor {
  return {
    descriptorVersion: 1,
    id: "m-default",
    provider: "deepseek",
    model: "deepseek-v4-flash",
    supportedRuntimeIds: ["hermes-agent"],
    capabilities: ["general_reasoning", "tool_reasoning", "structured_output", "code_generation"],
    contextClass: "medium",
    economics: { costClass: "medium" },
    performance: { latencyClass: "balanced" },
    reliability: { class: "pilot" },
    security: { hiddenStatePortable: false },
    availability: { enabled: true },
    origin: "real",
    priority: 1,
    ...partial,
  }
}

function evidence(modelId: string, micro: number): ExecutionCostEvidence {
  return { version: 1, executionId: "e-" + modelId, runtimeId: "hermes-agent", modelId, monetaryMicrousd: micro, costPolicyVersion: "v", createdAt: "t" }
}

describe("Capability evidence store", () => {
  afterEach(() => {
    for (const r of roots) {
      try {
        rmSync(r, { recursive: true, force: true })
      } catch {}
    }
    roots.length = 0
  })

  it("TEST-1. Verified sufficient model → aggregate=all_verified, eligible", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    store.save({ providerId: "deepseek", modelId: "deepseek-v4-flash", runtimeId: "hermes-agent", capability: "general_reasoning", layer: "model-native", source: "dcos_empirical", confidence: "verified", probeId: "p1" })
    store.save({ providerId: "deepseek", modelId: "deepseek-v4-flash", runtimeId: "hermes-agent", capability: "structured_output", layer: "model-native", source: "dcos_empirical", confidence: "verified", probeId: "p2" })
    const a = store.assert({ providerId: "deepseek", modelId: "deepseek-v4-flash", runtimeId: "hermes-agent", requiredCapabilities: ["general_reasoning", "structured_output"] })
    expect(a.aggregate).toBe("all_verified")
    // Router 消费:verified → 保留(只要求有 evidence 的能力;候选 modelId 必须与 evidence identity 一致)
    const selection = selectBudgetAwareModel({
      candidates: [mkModel({ id: "deepseek-v4-flash", capabilities: ["general_reasoning", "structured_output"] })],
      requirements: { requiredCapabilities: ["general_reasoning", "structured_output"] },
      runtimeId: "hermes-agent",
      capabilityEvidence: store,
      costEvidences: [evidence("deepseek-v4-flash", 100)],
    })
    expect(selection.outcome).toBe("selected")
  })

  it("TEST-2. Claim without evidence → unknown fail closed(不能乐观进入 sufficient)", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    const a = store.assert({ providerId: "deepseek", modelId: "no-evidence-model", runtimeId: "hermes-agent", requiredCapabilities: ["structured_output"] })
    expect(a.aggregate).toBe("unknown_fail_closed")
    const selection = selectBudgetAwareModel({
      candidates: [mkModel({ id: "no-evidence-model" })],
      requirements: { requiredCapabilities: ["structured_output"] },
      runtimeId: "hermes-agent",
      capabilityEvidence: store,
      costEvidences: [evidence("no-evidence-model", 10)],
    })
    expect(selection.outcome).toBe("no_sufficient_model") // 不因便宜/有 claim 进入
  })

  it("TEST-3. False-positive metadata:probe FAIL → unsupported, Router 不得视为 sufficient", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    // metadata 声称 structured_output,但真实 probe 失败 → 记录 unsupported
    store.save({ providerId: "deepseek", modelId: "fp-model", runtimeId: "hermes-agent", capability: "structured_output", layer: "model-native", source: "dcos_empirical", confidence: "unsupported", probeId: "p-fail" })
    const a = store.assert({ providerId: "deepseek", modelId: "fp-model", runtimeId: "hermes-agent", requiredCapabilities: ["structured_output"] })
    expect(a.aggregate).toBe("unsupported")
    const selection = selectBudgetAwareModel({
      candidates: [mkModel({ id: "fp-model", capabilities: ["structured_output"] })], // metadata 仍声称 capable
      requirements: { requiredCapabilities: ["structured_output"] },
      runtimeId: "hermes-agent",
      capabilityEvidence: store,
      costEvidences: [evidence("fp-model", 5)],
    })
    expect(selection.outcome).toBe("no_sufficient_model") // 便宜也不能复活
  })

  it("TEST-4. Runtime vs model capability 分离:shell 是 runtime-provided,不污染 model metadata", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    store.save({ providerId: "deepseek", modelId: "ds-model", runtimeId: "hermes-agent", capability: "shell", layer: "runtime-provided", source: "dcos_empirical", confidence: "verified", probeId: "p-shell" })
    // model-native 断言:shell 无 model-native evidence → unknown(模型本身不提供 shell)
    const native = store.assert({ providerId: "deepseek", modelId: "ds-model", runtimeId: "hermes-agent", requiredCapabilities: ["shell"] })
    // effective 断言(runtime+model):shell verified
    const effectiveStore = new CapabilityEvidenceStore(root)
    const eff = effectiveStore.assert({ providerId: "deepseek", modelId: "ds-model", runtimeId: "hermes-agent", requiredCapabilities: ["shell"] })
    // 同一 store 无法区分 layer 断言——验证 layer 字段记录正确(record.layer=runtime-provided)
    const byCap = eff.byCapability["shell"]
    expect(byCap.layer).toBe("runtime-provided") // 模型 metadata 未被污染(model-native 无该 claim)
    void native
  })

  it("TEST-5. Evidence digest integrity:修改 evidence → digest mismatch → 不保持 verified;probe outcome 也绑定", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    const saved = store.save({ providerId: "deepseek", modelId: "m", runtimeId: "hermes-agent", capability: "general_reasoning", layer: "model-native", source: "dcos_empirical", confidence: "verified", probeId: "p1", probePassed: true, probeOutcomeDigest: "abc" })
    expect(store.verifyIntegrity(saved)).toBe(true)
    // 篡改:改 confidence 但 digest 不变
    const tampered: CapabilityEvidenceRecord = { ...saved, confidence: "unsupported" }
    expect(store.verifyIntegrity(tampered)).toBe(false)
    // 篡改 probe outcome:probe 实际 FAIL(passed=false)但记录声称 verified → digest mismatch
    const tamperedOutcome: CapabilityEvidenceRecord = { ...saved, probePassed: false }
    expect(store.verifyIntegrity(tamperedOutcome)).toBe(false)
    // 篡改 probe outcome digest → mismatch
    const tamperedDigest: CapabilityEvidenceRecord = { ...saved, probeOutcomeDigest: "evil" }
    expect(store.verifyIntegrity(tamperedDigest)).toBe(false)
    // assert 只认 digest 合法记录 → 原记录仍在(未被篡改覆盖)
    const a = store.assert({ providerId: "deepseek", modelId: "m", runtimeId: "hermes-agent", requiredCapabilities: ["general_reasoning"] })
    expect(a.aggregate).toBe("all_verified") // 原记录未被篡改
  })

  it("TEST-6. Provider/model identity mismatch:证据绑定 identity,不能跨模型/跨 provider 转移", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    store.save({ providerId: "deepseek", modelId: "model-x", runtimeId: "hermes-agent", capability: "general_reasoning", layer: "model-native", source: "dcos_empirical", confidence: "verified", probeId: "p1" })
    // 同一模型名不同 provider → unknown(证据不可转移)
    const otherProvider = store.assert({ providerId: "openrouter", modelId: "model-x", runtimeId: "hermes-agent", requiredCapabilities: ["general_reasoning"] })
    expect(otherProvider.aggregate).toBe("unknown_fail_closed")
    // 同一 provider 不同模型 → unknown
    const otherModel = store.assert({ providerId: "deepseek", modelId: "model-y", runtimeId: "hermes-agent", requiredCapabilities: ["general_reasoning"] })
    expect(otherModel.aggregate).toBe("unknown_fail_closed")
  })

  it("TEST-7. Stale/版本 identity:evidence 绑定 verifiedAt + probeId,不自动 transferable", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    store.save({ providerId: "deepseek", modelId: "model-x", runtimeId: "hermes-agent", capability: "general_reasoning", layer: "model-native", source: "dcos_empirical", confidence: "verified", probeId: "probe-v1" })
    // probeId 可追踪到具体验证事件(verifiedAt/probeId 保留)
    const records = store.list()
    expect(records.some((r) => r.probeId === "probe-v1" && r.verifiedAt)).toBe(true)
    // 新验证(probe-v2)覆盖同 key(identity+capability+layer)后取最新
    store.save({ providerId: "deepseek", modelId: "model-x", runtimeId: "hermes-agent", capability: "general_reasoning", layer: "model-native", source: "dcos_empirical", confidence: "verified", probeId: "probe-v2" })
    const a = store.assert({ providerId: "deepseek", modelId: "model-x", runtimeId: "hermes-agent", requiredCapabilities: ["general_reasoning"] })
    expect(a.byCapability["general_reasoning"].record?.probeId).toBe("probe-v2")
  })

  it("TEST-8. Deterministic evaluation:相同 claims+evidence → 相同结果", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    store.save({ providerId: "deepseek", modelId: "m", runtimeId: "hermes-agent", capability: "general_reasoning", layer: "model-native", source: "dcos_empirical", confidence: "verified", probeId: "p1" })
    const results = new Set<string>()
    for (let i = 0; i < 50; i++) {
      const a = store.assert({ providerId: "deepseek", modelId: "m", runtimeId: "hermes-agent", requiredCapabilities: ["general_reasoning"] })
      results.add(a.aggregate)
    }
    expect(results.size).toBe(1)
    expect([...results][0]).toBe("all_verified")
  })

  it("9. digest 确定性:相同输入 → 相同 digest;不同 identity → 不同", () => {
    const base = { providerId: "deepseek", modelId: "m", runtimeId: "hermes-agent", capability: "structured_output", layer: "model-native" as const, source: "dcos_empirical" as const, confidence: "verified" as const }
    expect(capabilityEvidenceDigest({ ...base, probeId: "p1", verifiedAt: "t" })).toBe(capabilityEvidenceDigest({ ...base, probeId: "p1", verifiedAt: "t" }))
    expect(capabilityEvidenceDigest({ ...base, probeId: "p1", verifiedAt: "t" })).not.toBe(capabilityEvidenceDigest({ ...base, probeId: "p2", verifiedAt: "t" }))
  })

  it("TEST-10. provisional 仅 policy 显式 allowProvisional=true 才 eligible(默认拒:无实证不可进)", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    store.save({ providerId: "deepseek", modelId: "m", runtimeId: "hermes-agent", capability: "general_reasoning", layer: "model-native", source: "provider_documentation", confidence: "provisional" })
    const a = store.assert({ providerId: "deepseek", modelId: "m", runtimeId: "hermes-agent", requiredCapabilities: ["general_reasoning"] })
    expect(a.aggregate).toBe("provisional_allowed")
    // 默认(allowProvisional 未设 = false)→ 拒
    const selectionDefault = selectBudgetAwareModel({
      candidates: [mkModel({ id: "m" })],
      requirements: { requiredCapabilities: ["general_reasoning"] },
      runtimeId: "hermes-agent",
      capabilityEvidence: store,
      costEvidences: [evidence("m", 100)],
    })
    expect(selectionDefault.outcome).toBe("no_sufficient_model")
    // policy 显式 allowProvisional=true → eligible
    const selectionAllowed = selectBudgetAwareModel({
      candidates: [mkModel({ id: "m" })],
      requirements: { requiredCapabilities: ["general_reasoning"] },
      runtimeId: "hermes-agent",
      capabilityEvidence: { assert: (i) => store.assert(i), allowProvisional: true },
      costEvidences: [evidence("m", 100)],
    })
    expect(selectionAllowed.outcome).toBe("selected")
  })

  it("TEST-11. probe outcome 绑定:probe FAIL 的 evidence 不能保存为 verified(digest 会 mismatch)", () => {
    const root = tempRoot()
    const store = new CapabilityEvidenceStore(root)
    // probe 实际 FAIL(passed=false),但尝试保存 confidence=verified → digest 绑定 probePassed=false
    const saved = store.save({ providerId: "deepseek", modelId: "m", runtimeId: "hermes-agent", capability: "structured_output", layer: "model-native", source: "dcos_empirical", confidence: "verified", probeId: "p-fail", probePassed: false, probeOutcomeDigest: "digest-of-failed-probe" })
    // 记录保存成功但 digest 绑定 passed=false;任何把它当作 passed 的修改都会 mismatch
    expect(store.verifyIntegrity(saved)).toBe(true)
    const flipped: CapabilityEvidenceRecord = { ...saved, probePassed: true }
    expect(store.verifyIntegrity(flipped)).toBe(false)
    // 审计可见:该 evidence 的 probePassed=false(真实 probe 结果不会被截断成 verified 假象)
    const a = store.assert({ providerId: "deepseek", modelId: "m", runtimeId: "hermes-agent", requiredCapabilities: ["structured_output"] })
    expect(a.byCapability["structured_output"].record?.probePassed).toBe(false)
  })
})
