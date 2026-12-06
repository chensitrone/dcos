/**
 * Rakazo Compute Profile（DCOS-RAKAZO-COMPUTE-PROFILE-1）。
 *
 * 审计事实(2026-08-17):Rakazo `threads.send` input = {botId, text, clientNonce?},
 * computer API(computer.status/boot/stop/takeover/input/files/readFile/screenUrl)
 * 与 supervisor computer-spec HostConfig 均无 CPU/RAM/profile 字段。
 * → light/standard/dev/high 是 DCOS 预留契约,不是 Rakazo 真实 API 字段。
 * → 本轮实现 DCOS 侧完整治理(policy + binding + integrity),不伪造 CPU/RAM 数字,
 *   applied resource shape 不可独立观测,如实报告 requested-only(§10/§42/§119)。
 *
 * Authority:DCOS chooses the profile. Rakazo receives, executes, reports.
 * Rakazo may not self-upgrade/downgrade/reinterpret(§2)。
 */
import { createHash } from "node:crypto"

export type RakazoComputeProfile = "light" | "standard" | "dev" | "high"

export const RAKAZO_COMPUTE_PROFILES: readonly RakazoComputeProfile[] = ["light", "standard", "dev", "high"]
export const RAKAZO_COMPUTE_POLICY_VERSION = "v1"
export const RAKAZO_DEFAULT_COMPUTE_PROFILE: RakazoComputeProfile = "standard"

/** 资源档排序(仅 resource ordering,不是质量/信任 ranking;§22)。 */
export function profileRank(profile: RakazoComputeProfile): number {
  return RAKAZO_COMPUTE_PROFILES.indexOf(profile)
}

export type ComputeProfileDescriptor = {
  profile: RakazoComputeProfile
  policyVersion: string
  /** 静态相对资源权重(router policy 用,不是财务价格;§10/§22)。 */
  relativeWeight: number
  /**
   * 真实语义(§23-24):dev 是"开发环境类"不是单纯 standard+RAM;
   * high 是"高资源类";light/standard 是"通用环境类"。
   * 二维建模:environmentClass × resourceClass。
   */
  semantics: {
    environmentClass: "general" | "development"
    resourceClass: "light" | "standard" | "high"
  }
  supported: boolean
}

/** Production profile catalog(§73:来自 production assembly,非 test fixture)。 */
export const RAKAZO_COMPUTE_PROFILE_CATALOG: Record<RakazoComputeProfile, ComputeProfileDescriptor> = {
  light: {
    profile: "light",
    policyVersion: RAKAZO_COMPUTE_POLICY_VERSION,
    relativeWeight: 1,
    semantics: { environmentClass: "general", resourceClass: "light" },
    supported: true,
  },
  standard: {
    profile: "standard",
    policyVersion: RAKAZO_COMPUTE_POLICY_VERSION,
    relativeWeight: 2,
    semantics: { environmentClass: "general", resourceClass: "standard" },
    supported: true,
  },
  dev: {
    profile: "dev",
    policyVersion: RAKAZO_COMPUTE_POLICY_VERSION,
    relativeWeight: 3,
    semantics: { environmentClass: "development", resourceClass: "standard" },
    supported: true,
  },
  high: {
    profile: "high",
    policyVersion: RAKAZO_COMPUTE_POLICY_VERSION,
    relativeWeight: 5,
    semantics: { environmentClass: "general", resourceClass: "high" },
    supported: true,
  },
}

/** Task 侧 profile 需求(§16-19:caller 只能表达 minimum,不能 force 最终档)。 */
export type ComputeProfileRequirements = {
  /** 至少某档(语义:minimum,最终由 policy 决定;§19)。 */
  minimumProfile?: RakazoComputeProfile
  /** 需要开发环境类(dev 的 environmentClass;§23)。 */
  requiredEnvironmentClass?: "general" | "development"
  /** 明确高资源需求(§64:必须 structured requirement,不能用"看起来难")。 */
  highResourceRequired?: boolean
}

export type ProfileRejection = {
  profile: RakazoComputeProfile
  reason: "below_minimum_compute_profile" | "missing_required_environment" | "below_high_resource" | "profile_not_supported"
}

export type ProfileSelectionResult = {
  selectedProfile: RakazoComputeProfile
  eligibleProfiles: RakazoComputeProfile[]
  rejectedProfiles: ProfileRejection[]
  policyVersion: string
  requirementsDigest: string
}

export function computeProfileRequirementsDigest(req: ComputeProfileRequirements): string {
  const canonical = [
    req.minimumProfile ?? "",
    req.requiredEnvironmentClass ?? "",
    String(req.highResourceRequired ?? false),
  ].join("|")
  return createHash("sha256").update(canonical).digest("hex")
}

/**
 * 纯函数 profile selection:deterministic,no IO,no LLM(§50-52)。
 * hard requirements 先于一切(§20);soft = minimum sufficient(§14/§99)。
 * 绝不因"更强"选高档(§21/§100)。
 */
export function selectRakazoComputeProfile(
  requirements: ComputeProfileRequirements,
  policyVersion: string = RAKAZO_COMPUTE_POLICY_VERSION,
): ProfileSelectionResult {
  const eligible: RakazoComputeProfile[] = []
  const rejected: ProfileRejection[] = []
  const minRank = requirements.minimumProfile ? profileRank(requirements.minimumProfile) : 0

  for (const profile of RAKAZO_COMPUTE_PROFILES) {
    const desc = RAKAZO_COMPUTE_PROFILE_CATALOG[profile]
    if (!desc.supported) {
      rejected.push({ profile, reason: "profile_not_supported" })
      continue
    }
    if (requirements.minimumProfile && profileRank(profile) < minRank) {
      rejected.push({ profile, reason: "below_minimum_compute_profile" })
      continue
    }
    if (requirements.requiredEnvironmentClass === "development" && desc.semantics.environmentClass !== "development") {
      rejected.push({ profile, reason: "missing_required_environment" })
      continue
    }
    if (requirements.highResourceRequired && desc.semantics.resourceClass !== "high") {
      rejected.push({ profile, reason: "below_high_resource" })
      continue
    }
    eligible.push(profile)
  }

  // minimum sufficient:无显式需求 → 默认档 standard(业务默认);
  // 有显式需求 → eligible 中 rank 最低(deterministic;同 rank 唯一)
  const noExplicitRequirement =
    !requirements.minimumProfile && !requirements.requiredEnvironmentClass && !requirements.highResourceRequired
  const selectedProfile = noExplicitRequirement
    ? RAKAZO_DEFAULT_COMPUTE_PROFILE
    : eligible.sort((a, b) => profileRank(a) - profileRank(b))[0] ?? RAKAZO_DEFAULT_COMPUTE_PROFILE

  return {
    selectedProfile,
    eligibleProfiles: eligible,
    rejectedProfiles: rejected,
    policyVersion,
    requirementsDigest: computeProfileRequirementsDigest(requirements),
  }
}

/**
 * ComputeProfileBinding:durable + immutable(§25-26/§35-36)。
 * Selection creates the binding. Restart reads the binding.
 */
export type ComputeProfileBinding = {
  version: 1
  executionId: string
  runtimeId: "rakazo"
  profile: RakazoComputeProfile
  policyVersion: string
  requirementsDigest: string
  createdAt: string
}

/** Integrity guard:binding 必须与 invocation request profile 强一致(§30-33/§77-78)。 */
export function verifyComputeProfileBinding(input: {
  binding?: ComputeProfileBinding | null
  requestProfile?: RakazoComputeProfile
}): { ok: true; profile: RakazoComputeProfile } | { ok: false; reason: string } {
  if (!input.binding) {
    return { ok: false, reason: "compute_profile_binding_missing: profile-aware execution 缺 binding,不允许用 Rakazo default 代替。" }
  }
  if (input.requestProfile === undefined) {
    return { ok: false, reason: "compute_profile_binding_missing: invocation 未声明 profile。" }
  }
  if (input.binding.profile !== input.requestProfile) {
    return {
      ok: false,
      reason:
        "compute_profile_binding_conflict: binding.profile=" + input.binding.profile +
        " ≠ invocation.profile=" + input.requestProfile + ";fail closed,invocation count=0。",
    }
  }
  return { ok: true, profile: input.binding.profile }
}

/** Durable binding store:Selection creates the binding. Restart reads the binding(§35-36)。 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export class ComputeProfileStore {
  constructor(private readonly root: string) {}

  private fileFor(executionId: string): string {
    const safe = executionId.replace(/[^a-zA-Z0-9_-]/g, "_")
    return join(this.root, safe + ".json")
  }

  async save(binding: ComputeProfileBinding): Promise<void> {
    mkdirSync(this.root, { recursive: true })
    const file = this.fileFor(binding.executionId)
    const tmp = file + ".tmp"
    writeFileSync(tmp, JSON.stringify(binding, null, 2), "utf8")
    renameSync(tmp, file)
  }

  async load(executionId: string): Promise<ComputeProfileBinding | null> {
    try {
      const raw = readFileSync(this.fileFor(executionId), "utf8")
      const parsed = JSON.parse(raw) as ComputeProfileBinding
      if (parsed.executionId !== executionId || parsed.runtimeId !== "rakazo") return null
      return parsed
    } catch {
      return null
    }
  }
}

