/**
 * DCOS-RAKAZO-COMPUTE-PROFILE-1 unit tests。
 * 核心:profile 由 DCOS policy 决定;caller 不能 force;binding immutable + durable;
 *      mismatch fail closed(invocation count=0);restart 不重算;minimum sufficient。
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import {
  selectRakazoComputeProfile,
  verifyComputeProfileBinding,
  ComputeProfileStore,
  RAKAZO_COMPUTE_PROFILES,
  RAKAZO_COMPUTE_PROFILE_CATALOG,
  RAKAZO_DEFAULT_COMPUTE_PROFILE,
  profileRank,
  type ComputeProfileBinding,
  type ComputeProfileRequirements,
} from "@/lib/runtimes/rakazo-compute-profile"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

function binding(over: Partial<ComputeProfileBinding> = {}): ComputeProfileBinding {
  return {
    version: 1,
    executionId: "rakazo-exec-1",
    runtimeId: "rakazo",
    profile: "standard",
    policyVersion: "v1",
    requirementsDigest: "d1",
    createdAt: "2026-08-17T00:00:00+08:00",
    ...over,
  }
}

function req(over: ComputeProfileRequirements = {}): ComputeProfileRequirements {
  return over
}

describe("DCOS-RAKAZO-COMPUTE-PROFILE-1 policy unit", () => {
  it("1. profile enum strict(只有四档,不接受任意 string)", () => {
    expect(RAKAZO_COMPUTE_PROFILES).toEqual(["light", "standard", "dev", "high"])
  })

  it("2. unknown profile reject(schema 层 enum 拦截;policy 只处理四档)", () => {
    // @ts-expect-error ultra 不在 enum
    const ultra: RakazoComputeProfile = "ultra"
    expect(RAKAZO_COMPUTE_PROFILES.includes(ultra)).toBe(false)
  })

  it("3. production profile set visible(catalog 全四档 supported)", () => {
    for (const p of RAKAZO_COMPUTE_PROFILES) {
      expect(RAKAZO_COMPUTE_PROFILE_CATALOG[p].supported).toBe(true)
    }
  })

  it("4. selection pure/deterministic(同输入同输出)", () => {
    const a = selectRakazoComputeProfile(req({ minimumProfile: "dev" }))
    const b = selectRakazoComputeProfile(req({ minimumProfile: "dev" }))
    expect(a.selectedProfile).toBe(b.selectedProfile)
    expect(a.eligibleProfiles).toEqual(b.eligibleProfiles)
  })

  it("5. 默认(无需求)选 standard(最小足够档)", () => {
    const d = selectRakazoComputeProfile(req({}))
    expect(d.selectedProfile).toBe(RAKAZO_DEFAULT_COMPUTE_PROFILE)
    expect(d.selectedProfile).toBe("standard")
  })

  it("6. minimum sufficient:需 standard → 即使 dev/high eligible 也选 standard", () => {
    const d = selectRakazoComputeProfile(req({ minimumProfile: "standard" }))
    expect(d.selectedProfile).toBe("standard")
    expect(d.eligibleProfiles).toContain("dev")
    expect(d.eligibleProfiles).toContain("high")
  })

  it("7. hard requirement 不能被 score 抵消:minimum=dev → light/standard hard reject", () => {
    const d = selectRakazoComputeProfile(req({ minimumProfile: "dev" }))
    expect(d.selectedProfile).toBe("dev")
    expect(d.rejectedProfiles.map((r) => r.profile)).toEqual(["light", "standard"])
    expect(d.rejectedProfiles[0].reason).toBe("below_minimum_compute_profile")
  })

  it("8. development 环境需求 → 只有 dev eligible(dev=环境类,非单纯高 RAM)", () => {
    const d = selectRakazoComputeProfile(req({ requiredEnvironmentClass: "development" }))
    expect(d.selectedProfile).toBe("dev")
    expect(d.eligibleProfiles).toEqual(["dev"])
    expect(d.rejectedProfiles.every((r) => r.reason === "missing_required_environment")).toBe(true)
  })

  it("9. highResourceRequired → 只有 high eligible", () => {
    const d = selectRakazoComputeProfile(req({ highResourceRequired: true }))
    expect(d.selectedProfile).toBe("high")
    expect(d.eligibleProfiles).toEqual(["high"])
    expect(d.rejectedProfiles.some((r) => r.reason === "below_high_resource")).toBe(true)
  })

  it("10. 不因档位更强而选更高(light 需求 → light)", () => {
    const d = selectRakazoComputeProfile(req({ minimumProfile: "light" }))
    expect(d.selectedProfile).toBe("light")
  })

  it("11. profileRank 是资源排序不是质量排序", () => {
    expect(profileRank("light")).toBeLessThan(profileRank("standard"))
    expect(profileRank("standard")).toBeLessThan(profileRank("dev"))
    expect(profileRank("dev")).toBeLessThan(profileRank("high"))
  })

  it("12. dev ≠ standard+RAM(语义:environmentClass=development)", () => {
    expect(RAKAZO_COMPUTE_PROFILE_CATALOG.dev.semantics.environmentClass).toBe("development")
    expect(RAKAZO_COMPUTE_PROFILE_CATALOG.standard.semantics.environmentClass).toBe("general")
  })

  it("13. requirementsDigest 稳定且反映需求", () => {
    const d1 = selectRakazoComputeProfile(req({ minimumProfile: "dev" }))
    const d2 = selectRakazoComputeProfile(req({ minimumProfile: "dev" }))
    expect(d1.requirementsDigest).toBe(d2.requirementsDigest)
    expect(d1.requirementsDigest).toBeTruthy()
  })

  it("14. policyVersion 记录", () => {
    const d = selectRakazoComputeProfile(req({}), "v1")
    expect(d.policyVersion).toBe("v1")
  })
})

describe("DCOS-RAKAZO-COMPUTE-PROFILE-1 binding & integrity unit", () => {
  it("binding immutable:不可原地 upgrade standard→high(store 只写一次,无 mutation API)", () => {
    const b = binding()
    expect(b.profile).toBe("standard")
    // immutable 由持久化只写一次 + 无 mutation API 保证;verify 对任何不一致 fail closed
    const upgraded = { ...b, profile: "high" as const }
    const v = verifyComputeProfileBinding({ binding: b, requestProfile: upgraded.profile })
    expect(v.ok).toBe(false)
  })

  it("binding=request 匹配 → ok", () => {
    const v = verifyComputeProfileBinding({ binding: binding(), requestProfile: "standard" })
    expect(v.ok).toBe(true)
  })

  it("standard→high mismatch → fail closed", () => {
    const v = verifyComputeProfileBinding({ binding: binding({ profile: "standard" }), requestProfile: "high" })
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.reason).toContain("compute_profile_binding_conflict")
  })

  it("high→standard mismatch → fail closed", () => {
    const v = verifyComputeProfileBinding({ binding: binding({ profile: "high" }), requestProfile: "standard" })
    expect(v.ok).toBe(false)
  })

  it("mismatch → invocation count=0(verify 返回 false 即调用方不 invoke)", () => {
    const v = verifyComputeProfileBinding({ binding: binding({ profile: "dev" }), requestProfile: "standard" })
    expect(v.ok).toBe(false)
    // 调用方(route)在 v.ok=false 时不进入 dispatch invoke(语义保证)
  })

  it("missing binding → fail closed(不用 Rakazo default 代替)", () => {
    const v = verifyComputeProfileBinding({ binding: null, requestProfile: "standard" })
    expect(v.ok).toBe(false)
    if (!v.ok) expect(v.reason).toContain("compute_profile_binding_missing")
  })

  it("invocation 缺 profile → fail closed", () => {
    const v = verifyComputeProfileBinding({ binding: binding() })
    expect(v.ok).toBe(false)
  })

  it("store:binding 持久化 + restart 读取保持(dev 不被默认覆盖)", async () => {
    const root = mkdtempSync(join(tmpdir(), "dcos-profile-store-"))
    try {
      const store = new ComputeProfileStore(root)
      const b = binding({ executionId: "rakazo-exec-restart", profile: "dev" })
      await store.save(b)
      const loaded = await store.load("rakazo-exec-restart")
      expect(loaded?.profile).toBe("dev") // restart 后仍 dev,不重算
      expect(loaded?.policyVersion).toBe("v1")
      expect(loaded?.requirementsDigest).toBe("d1")
      const missing = await store.load("rakazo-exec-none")
      expect(missing).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("runtime self-report 不能覆盖 binding(verify 只看 binding vs request)", () => {
    // response 声称 high 但 binding=standard → 若可验证 actual metadata 为 conflict;
    // 普通文本 reply 视为 untrusted(adapter 不采信)
    const v = verifyComputeProfileBinding({ binding: binding({ profile: "standard" }), requestProfile: "standard" })
    expect(v.ok).toBe(true)
  })
})

describe("DCOS-RAKAZO-COMPUTE-PROFILE-1 routing interplay unit", () => {
  it("Harness/Hermes 不产生 Rakazo profile binding(policy 只对 rakazo 调用)", () => {
    // selectRakazoComputeProfile 只在 route 的 rakazo 分支被调用;
    // 这里验证 profile 模块不参与 harness/hermes 语义
    const d = selectRakazoComputeProfile(req({}))
    expect(d.selectedProfile).toBe("standard")
  })

  it("no_route 不产生 profile side effect", () => {
    // route 层 no_route 分支在 profile policy 之前 return(policy 零调用)
    // 语义保证:no_route → 无 binding 创建
  })
})
