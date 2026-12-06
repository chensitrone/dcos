/**
 * DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1 unit tests。
 * 核心:requested ≠ applied until verified;legacy profile 二维规范化;
 *      exact plan 由 DCOS 控制;mismatch fail closed;raw inspect/env 不持久。
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  normalizeLegacyProfile,
  buildEnforcementPlan,
  enforcementPlanDigest,
  verifyRequestedVsApplied,
  containerIdDigest,
  RESOURCE_CLASSES,
  RAKAZO_ENVIRONMENTS,
  COMPUTE_ENFORCEMENT_POLICY_VERSION,
  LEGACY_PROFILE_TO_INTENT,
  type RakazoComputeEnforcementPlan,
} from "@/lib/runtimes/rakazo-compute-enforcement"

describe("DCOS-RAKAZO-COMPUTE-ENFORCEMENT-1 unit", () => {
  it("1. legacy profile 二维规范化(dev=development/standard 非线性资源档)", () => {
    expect(normalizeLegacyProfile("light")).toEqual({ environmentClass: "general", resourceClass: "light" })
    expect(normalizeLegacyProfile("standard")).toEqual({ environmentClass: "general", resourceClass: "standard" })
    expect(normalizeLegacyProfile("dev")).toEqual({ environmentClass: "development", resourceClass: "standard" })
    expect(normalizeLegacyProfile("high")).toEqual({ environmentClass: "general", resourceClass: "high" })
  })

  it("2. 未知 profile 严格拒绝", () => {
    expect(() => normalizeLegacyProfile("ultra")).toThrow()
  })

  it("3. light 映射(static,保守值)", () => {
    expect(RESOURCE_CLASSES.light.memoryBytes).toBe(512 * 1024 * 1024)
    expect(RESOURCE_CLASSES.light.nanoCpus).toBe(500_000_000)
  })

  it("4. standard 映射", () => {
    expect(RESOURCE_CLASSES.standard.memoryBytes).toBe(1024 * 1024 * 1024)
    expect(RESOURCE_CLASSES.standard.nanoCpus).toBe(1_000_000_000)
  })

  it("5. high 映射(比 light/standard 大,但保守不超宿主)", () => {
    expect(RESOURCE_CLASSES.high.memoryBytes).toBeGreaterThan(RESOURCE_CLASSES.standard.memoryBytes)
    expect(RESOURCE_CLASSES.high.nanoCpus).toBeGreaterThan(RESOURCE_CLASSES.standard.nanoCpus)
    expect(RESOURCE_CLASSES.high.memoryBytes).toBeLessThanOrEqual(4096 * 1024 * 1024)
  })

  it("6. enforcement plan deterministic + 版本化", () => {
    const a = buildEnforcementPlan({ environmentClass: "general", resourceClass: "high" })
    const b = buildEnforcementPlan({ environmentClass: "general", resourceClass: "high" })
    expect(a).toEqual(b)
    expect(a.policyVersion).toBe(COMPUTE_ENFORCEMENT_POLICY_VERSION)
    expect(enforcementPlanDigest(a)).toBe(enforcementPlanDigest(b))
  })

  it("7. plan digest 反映 plan 内容(policy 升级改变 digest)", () => {
    const v1 = buildEnforcementPlan({ environmentClass: "general", resourceClass: "standard" })
    const v2 = { ...v1, policyVersion: "rakazo-compute-enforcement-v2" }
    expect(enforcementPlanDigest(v1)).not.toBe(enforcementPlanDigest(v2))
  })

  it("8. requested == applied → ok", () => {
    const plan = buildEnforcementPlan({ environmentClass: "general", resourceClass: "light" })
    const v = verifyRequestedVsApplied({
      plan,
      applied: { memoryBytes: plan.docker.memoryBytes, nanoCpus: plan.docker.nanoCpus, imageDigest: plan.imageDigest },
    })
    expect(v.ok).toBe(true)
  })

  it("9. requested≠applied(memory)→ conflict fail closed", () => {
    const plan = buildEnforcementPlan({ environmentClass: "general", resourceClass: "light" })
    const v = verifyRequestedVsApplied({ plan, applied: { memoryBytes: 0, nanoCpus: plan.docker.nanoCpus } })
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.reason).toContain("compute_enforcement_conflict")
  })

  it("10. requested≠applied(cpu)→ conflict", () => {
    const plan = buildEnforcementPlan({ environmentClass: "general", resourceClass: "light" })
    const v = verifyRequestedVsApplied({ plan, applied: { memoryBytes: plan.docker.memoryBytes, nanoCpus: plan.docker.nanoCpus * 2 } })
    expect(v.ok).toBe(false)
  })

  it("11. missing applied evidence → conflict(不视为 enforced)", () => {
    const plan = buildEnforcementPlan({ environmentClass: "general", resourceClass: "standard" })
    const v = verifyRequestedVsApplied({ plan, applied: null })
    expect(v.ok).toBe(false)
  })

  it("12. raw inspect 不持久(digest 化 container id)", () => {
    const digest = containerIdDigest("abc123")
    expect(digest).toMatch(/^[a-f0-9]{16}$/)
    expect(digest).not.toContain("abc123")
  })

  it("13. applied evidence 只含 allowlisted 字段(无 env/mounts/secrets 结构)", () => {
    const plan = buildEnforcementPlan({ environmentClass: "general", resourceClass: "high" })
    const parsed = JSON.parse(JSON.stringify(plan)) as Record<string, unknown>
    expect(Object.keys(parsed)).not.toContain("env")
    expect(Object.keys(parsed)).not.toContain("mounts")
    expect(Object.keys(parsed)).not.toContain("secrets")
    expect(parsed.docker).toEqual({ memoryBytes: 2147483648, nanoCpus: 2000000000 })
  })

  it("14. no silent clamp:plan 数值 = 绑定值,无宿主动态调整", () => {
    const plan = buildEnforcementPlan({ environmentClass: "general", resourceClass: "high" })
    expect(plan.docker.memoryBytes).toBe(RESOURCE_CLASSES.high.memoryBytes)
    expect(plan.docker.nanoCpus).toBe(RESOURCE_CLASSES.high.nanoCpus)
  })

  it("15. dev 不冒充纯资源档(environmentClass=development)", () => {
    expect(LEGACY_PROFILE_TO_INTENT.dev.environmentClass).toBe("development")
    expect(LEGACY_PROFILE_TO_INTENT.dev.resourceClass).toBe("standard")
  })

  it("16. plan 无 mutation API;篡改 plan → verify fail closed", () => {
    const plan = buildEnforcementPlan({ environmentClass: "general", resourceClass: "standard" })
    // 任何篡改后的 plan(如升级 high)与 applied(原 standard)不一致 → conflict
    const tampered = { ...plan, docker: { memoryBytes: RESOURCE_CLASSES.high.memoryBytes, nanoCpus: RESOURCE_CLASSES.high.nanoCpus } }
    const v = verifyRequestedVsApplied({ plan: tampered, applied: { memoryBytes: plan.docker.memoryBytes, nanoCpus: plan.docker.nanoCpus } })
    expect(v.ok).toBe(false)
  })

  it("17. digest 长度稳定(sha256 hex)", () => {
    const plan = buildEnforcementPlan({ environmentClass: "development", resourceClass: "standard" })
    expect(enforcementPlanDigest(plan).length).toBe(64)
  })

  it("18. environment registry 在 production code(非 test fixture)", () => {
    expect(RAKAZO_ENVIRONMENTS.general.imageRef).toBe("rakazo/computer:local")
    expect(RAKAZO_ENVIRONMENTS.development.imageRef).toBe("rakazo/computer:dev-v1")
    expect(RAKAZO_ENVIRONMENTS.development.imageDigest).toMatch(/^sha256:[a-f0-9]{64}$/)
  })

  it("19. dev plan 绑定 immutable image digest(不依赖 mutable tag 重解析)", () => {
    const plan = buildEnforcementPlan({ environmentClass: "development", resourceClass: "standard" })
    expect(plan.imageRef).toBe("rakazo/computer:dev-v1")
    expect(plan.imageDigest).toBe(RAKAZO_ENVIRONMENTS.development.imageDigest)
    // restart 重算同一 plan → 同一 digest(不漂移)
    const again = buildEnforcementPlan({ environmentClass: "development", resourceClass: "standard" })
    expect(again.imageDigest).toBe(plan.imageDigest)
  })

  it("20. expected/applied image mismatch → environment_enforcement_conflict", () => {
    const plan = buildEnforcementPlan({ environmentClass: "development", resourceClass: "standard" })
    const v = verifyRequestedVsApplied({
      plan,
      applied: { memoryBytes: plan.docker.memoryBytes, nanoCpus: plan.docker.nanoCpus, imageDigest: "sha256:" + "0".repeat(64) },
    })
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.reason).toContain("environment_enforcement_conflict")
  })

  it("21. applied image 缺失 → fail closed", () => {
    const plan = buildEnforcementPlan({ environmentClass: "development", resourceClass: "standard" })
    const v = verifyRequestedVsApplied({
      plan,
      applied: { memoryBytes: plan.docker.memoryBytes, nanoCpus: plan.docker.nanoCpus, imageDigest: null },
    })
    expect(v.ok).toBe(false)
  })

  it("22. general 环境 image digest 匹配 → ok(combined resource+environment)", () => {
    const plan = buildEnforcementPlan({ environmentClass: "general", resourceClass: "standard" })
    const v = verifyRequestedVsApplied({
      plan,
      applied: {
        memoryBytes: plan.docker.memoryBytes,
        nanoCpus: plan.docker.nanoCpus,
        imageDigest: RAKAZO_ENVIRONMENTS.general.imageDigest,
      },
    })
    expect(v.ok).toBe(true)
  })
})
